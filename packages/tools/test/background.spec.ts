import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runCommandTool } from "../src/builtin.js";
import { killProcessTool, readProcessOutputTool } from "../src/builtin-jobs.js";
import { createJobService } from "../src/jobs.js";
import { ToolError } from "../src/types.js";

const root = mkdtempSync(join(tmpdir(), "hibot-bg-"));
const jobs = createJobService();

afterAll(async () => {
  jobs.stopAll();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录留给系统清理 */
  }
});

const ctx = (withJobs = true) => ({
  workspaceRoot: root,
  tier: "workspace" as const,
  signal: new AbortController().signal,
  ...(withJobs ? { jobs } : {}),
});

/** 永不自己退出的命令：用来验证"5 秒转后台"和"能杀掉" */
const LONG = 'node -e "setInterval(() => {}, 1000)"';

describe("长命令转后台", () => {
  it("超过 5 秒没跑完就转后台，返回 jobId 而不是干等", async () => {
    const started = Date.now();
    const r = await runCommandTool.execute({ command: LONG }, ctx());
    const elapsed = Date.now() - started;

    // 不能在 5 秒窗口里死等命令结束
    expect(elapsed).toBeGreaterThanOrEqual(4_800);
    expect(elapsed).toBeLessThan(9_000);
    expect(r.content).toContain("转到后台");
    expect(r.isError).toBeUndefined();

    const jobId = /jobId=([0-9a-f-]{8,})/.exec(r.content)?.[1];
    expect(jobId, "转后台必须给出 jobId，否则模型再也找不到这个命令").toBeTruthy();

    // 收拾干净
    if (jobId) jobs.kill(jobId);
  }, 20_000);

  it("转后台后能跟进输出，也能停掉", async () => {
    const run = await runCommandTool.execute({ command: LONG }, ctx());
    const jobId = /jobId=([0-9a-f-]{8,})/.exec(run.content)?.[1] ?? "";

    const read = await readProcessOutputTool.execute({ jobId }, ctx());
    expect(read.content).toContain("仍在运行");
    // 输出为空时也要告诉模型"下次带哪个 offset 继续读"，否则它不知道该怎么跟进
    expect(read.content).toContain("offset=");

    const killed = await killProcessTool.execute({ jobId }, ctx());
    expect(killed.content).toContain("已停止");

    // 等真实终态落下来再断言（status 只在 close 事件里变）
    const deadline = Date.now() + 10_000;
    while (jobs.get(jobId)?.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(jobs.get(jobId)?.status).toBe("killed");
  }, 30_000);

  it("已经结束的任务再 kill 会说明不需要停，而不是报错", async () => {
    const run = await runCommandTool.execute({ command: 'node -e "console.log(1)"' }, ctx());
    const jobId = /jobId=([0-9a-f-]{8,})/.exec(run.content)?.[1] ?? "";
    // 快速命令根本不会转后台，所以拿一个真实 job 来测：先起一个再等它结束
    const quick = jobs.start({ command: 'node -e "console.log(1)"', cwd: root });
    const deadline = Date.now() + 10_000;
    while (jobs.get(quick.id)?.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const again = await killProcessTool.execute({ jobId: quick.id }, ctx());
    expect(again.content).toContain("已经不在运行");
    expect(jobId).toBe("");
  }, 20_000);

  it("宿主没提供后台服务时，run_command 报可读错误而不是崩", async () => {
    await expect(runCommandTool.execute({ command: "echo hi" }, ctx(false))).rejects.toThrow(ToolError);
    await expect(runCommandTool.execute({ command: "echo hi" }, ctx(false))).rejects.toThrow(/后台命令服务/);
  });
});
