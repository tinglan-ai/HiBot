import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TaskDetail, TaskList, TaskOutput, StopTaskResult } from "@hibot/protocol";
import { openDb, type Db } from "@hibot/store";
import { migrate, defaultMigrationsDir, createSessionsRepo, createTaskRunsRepo } from "@hibot/store";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";

const ProblemBody = z.object({ code: z.string() });

/** 先吐一行输出、然后一直活着的命令：列表、读输出、stop 都用得上 */
const LONG = 'node -e "console.log(1);setInterval(() => {}, 1000)"';

/** 等条件成立。子进程输出与 close 事件都是异步的，靠 sleep 猜时长迟早 flaky */
async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${what}`);
}

describe("任务中心接口", () => {
  it("active / done 分组：active 只有在跑，done 是所有终态，均按时间倒序", async () => {
    const { app, db, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      const running = tasks.insert({ sessionId, agentId: "default", jobId: "j-run", command: "npm test" });
      const done = tasks.insert({ sessionId, agentId: "default", jobId: "j-done", command: "echo ok" });
      const failed = tasks.insert({ sessionId, agentId: "default", jobId: "j-fail", command: "false" });
      db.prepare("UPDATE task_runs SET created_at = ? WHERE id = ?").run(3_000, running.id);
      db.prepare("UPDATE task_runs SET created_at = ? WHERE id = ?").run(2_000, done.id);
      db.prepare("UPDATE task_runs SET created_at = ? WHERE id = ?").run(1_000, failed.id);
      tasks.finishByJobId("j-done", "done", { exitCode: 0, outputBytes: 2 });
      tasks.finishByJobId("j-fail", "failed", { exitCode: 1, outputBytes: 0 });

      const activeRes = await app.request("/v1/tasks?status=active", { headers: auth });
      expect(activeRes.status).toBe(200);
      const active = TaskList.parse(await activeRes.json()).tasks;
      expect(active.map((t) => t.id)).toEqual([running.id]);
      expect(active[0]?.agentName).toBe("HiBot");

      const doneRes = await app.request("/v1/tasks?status=done", { headers: auth });
      const completed = TaskList.parse(await doneRes.json()).tasks;
      expect(completed.map((t) => t.id)).toEqual([done.id, failed.id]);
      expect(completed.map((t) => t.status)).toEqual(["done", "failed"]);

      // 非法 status 不能被悄悄当成 all：否则「进行中」页签会混进已完成任务
      const badRes = await app.request("/v1/tasks?status=bogus", { headers: auth });
      expect(badRes.status).toBe(400);
      expect(ProblemBody.parse(await badRes.json()).code).toBe("VALIDATION_FAILED");
    } finally {
      db.close();
    }
  });

  it("详情能拿到命令与时间线字段；未知 id 返回 404", async () => {
    const { app, db, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      const row = tasks.insert({ sessionId, agentId: null, jobId: "j-1", command: "npm run build" });

      const res = await app.request(`/v1/tasks/${row.id}`, { headers: auth });
      expect(res.status).toBe(200);
      const detail = TaskDetail.parse(await res.json()).task;
      expect(detail.command).toBe("npm run build");
      expect(detail.createdAt).toBeGreaterThan(0);
      expect(detail.startedAt).not.toBeNull();
      expect(detail.finishedAt).toBeNull();

      const missing = await app.request("/v1/tasks/not-a-real-task", { headers: auth });
      expect(missing.status).toBe(404);
      expect(ProblemBody.parse(await missing.json()).code).toBe("NOT_FOUND");
    } finally {
      db.close();
    }
  });

  it("重启后：running 自动标 interrupted，旧输出给明确提示而不是假空输出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-tasks-restart-"));
    const dbPath = join(dir, "hibot.db");
    // 先在"旧进程"的库里留一条 running 任务
    const seedDb = openDb(dbPath);
    migrate(seedDb, defaultMigrationsDir());
    const session = createSessionsRepo(seedDb).create({ agentId: "default" });
    const old = createTaskRunsRepo(seedDb).insert({
      sessionId: session.id,
      agentId: "default",
      jobId: "j-old",
      command: "npm test",
    });
    seedDb.close();

    // 新进程打开同一个库：makeHost 与 startHost 一样先 interruptRunning
    const reopened: Db = openDb(dbPath);
    const { app, db, tasks } = makeHost({ db: reopened });
    try {
      expect(tasks.get(old.id)?.status).toBe("interrupted");

      const doneRes = await app.request("/v1/tasks?status=done", { headers: auth });
      const done = TaskList.parse(await doneRes.json()).tasks;
      expect(done.map((t) => t.id)).toContain(old.id);
      expect(done.find((t) => t.id === old.id)?.status).toBe("interrupted");

      const outRes = await app.request(`/v1/tasks/${old.id}/output`, { headers: auth });
      expect(outRes.status).toBe(200);
      const output = TaskOutput.parse(await outRes.json());
      expect(output.output).toBe("");
      expect(output.nextOffset).toBe(0);
      expect(output.finished).toBe(true);
      expect(output.note).toBe("宿主重启前的输出不再可读");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("活任务的输出按 offset 增量读；unknown id 的 output 也是 404", async () => {
    const { app, jobs, tasks, workspaceRoot, db } = makeHost();
    try {
      const sessionId = await createSession(app);
      const job = jobs.start({ command: LONG, cwd: workspaceRoot });
      const row = tasks.insert({ sessionId, agentId: null, jobId: job.id, command: LONG });
      try {
        await waitFor(
          () => ((jobs.get(job.id)?.outputChars ?? 0) > 0 ? true : undefined),
          "任务产生输出",
        );
        const res = await app.request(`/v1/tasks/${row.id}/output`, { headers: auth });
        expect(res.status).toBe(200);
        const output = TaskOutput.parse(await res.json());
        expect(output.output).toContain("1");
        expect(output.nextOffset).toBeGreaterThan(0);
        expect(output.finished).toBe(false);
      } finally {
        jobs.kill(job.id);
      }

      const missing = await app.request("/v1/tasks/nope/output", { headers: auth });
      expect(missing.status).toBe(404);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it(
    "工具执行链路：run_command 转后台会自动落一条任务，结束后进入 done 分组",
    async () => {
      const command = 'node -e "console.log(\'bg-ok\');setTimeout(() => {}, 60000)"';
      const { app, jobs, tasks, db } = makeHost({
        provider: scriptedProvider([
          toolCallEvents("call-1", "run_command", { command }),
          textEvents("已经转后台了"),
        ]),
      });
      try {
        const sessionId = await createSession(app);
        const sendRes = await app.request(`/v1/sessions/${sessionId}/messages`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ sessionId, text: "跑个长任务", clientMessageId: "m-1" }),
        });
        expect(sendRes.status).toBe(200);

        const row = await waitFor(() => tasks.list("active")[0], "任务被工具链路落账");
        expect(row.sessionId).toBe(sessionId);
        expect(row.agentId).toBe("default");
        expect(row.command).toBe(command);
        expect(row.status).toBe("running");

        // 停掉，避免用例收尾留一个 60 秒的孤儿进程；顺便验证终态回调落库
        const stop = await app.request(`/v1/tasks/${row.id}/stop`, { method: "POST", headers: auth });
        expect(StopTaskResult.parse(await stop.json()).stopped).toBe(true);
        const killed = await waitFor(
          () => (tasks.get(row.id)?.status === "killed" ? tasks.get(row.id) : undefined),
          "任务进入 killed",
        );
        expect(killed.finishedAt).not.toBeNull();
      } finally {
        jobs.stopAll();
        db.close();
      }
    },
    30_000,
  );

  it("stop 真的杀掉进程并把任务记成 killed；重复 stop 返回 false", async () => {
    const { app, jobs, tasks, workspaceRoot, db } = makeHost();
    try {
      const sessionId = await createSession(app);
      const job = jobs.start({ command: LONG, cwd: workspaceRoot });
      const row = tasks.insert({ sessionId, agentId: null, jobId: job.id, command: LONG });

      const res = await app.request(`/v1/tasks/${row.id}/stop`, { method: "POST", headers: auth });
      expect(res.status).toBe(200);
      expect(StopTaskResult.parse(await res.json()).stopped).toBe(true);

      // 终态来自 JobService 的 close 回调，不会在 kill 返回时同步写好
      const killed = await waitFor(
        () => (tasks.get(row.id)?.status === "killed" ? tasks.get(row.id) : undefined),
        "任务进入 killed",
      );
      // 退出码是平台相关的（Windows taskkill 常给 1），这里只守状态本身
      expect(killed.status).toBe("killed");

      const again = await app.request(`/v1/tasks/${row.id}/stop`, { method: "POST", headers: auth });
      expect(StopTaskResult.parse(await again.json()).stopped).toBe(false);

      const missing = await app.request("/v1/tasks/nope/stop", { method: "POST", headers: auth });
      expect(missing.status).toBe(404);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });
});
