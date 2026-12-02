import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TaskSteps } from "@hibot/protocol";
import { pruneTaskArtifacts } from "../src/routes/task-steps.js";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";

const ProblemBody = z.object({ code: z.string() });

it("保留接口持久化标记，手动清理只标记过期记录", async () => {
  const { app, db, tasks, workspaceRoot } = makeHost();
  try {
    const sessionId = await createSession(app);
    const task = tasks.insert({ sessionId, agentId: null, jobId: "artifact-http", command: "test" });
    tasks.finishByJobId(task.jobId, "done", { exitCode: 0, outputBytes: 0 });
    const path = join(workspaceRoot, "artifact.txt");
    writeFileSync(path, "仍在磁盘");
    tasks.addArtifact({ taskId: task.id, path, bytes: 1, createdAt: 0, messageId: null });
    tasks.addArtifact({ taskId: task.id, path: join(workspaceRoot, "keep.txt"), bytes: 1, messageId: null });
    const keep = tasks.listSteps(task.id).artifacts.find((row) => row.path.endsWith("keep.txt"))!;
    const saved = await app.request(`/v1/tasks/${task.id}/artifacts/${keep.id}/retain`, { method: "PUT", headers: auth });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ retained: true });
    const prune = () => app.request("/v1/tasks/artifacts/prune", { method: "POST", headers: auth });
    expect(await (await prune()).json()).toEqual({ scanned: 1, marked: 1, skipped: 0 });
    expect(await (await prune()).json()).toEqual({ scanned: 0, marked: 0, skipped: 0 });
    const detail = TaskSteps.parse(await (await app.request(`/v1/tasks/${task.id}/steps`, { headers: auth })).json());
    expect(detail.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ path, expiresAt: expect.any(Number), deletedAt: expect.any(Number) }),
      expect.objectContaining({ id: keep.id, retained: true, deletedAt: null }),
    ]));
    expect(readFileSync(path, "utf8")).toBe("仍在磁盘");
  } finally {
    db.close();
  }
});

it("七天保留期只标记八天前的记录，三天前的记录保留", async () => {
  const dataDir = join(tmpdir(), `hibot-retention-seven-day-${process.pid}-${Date.now()}`);
  const { app, db, tasks } = makeHost({ dataDir, workspaceRoot: dataDir });
  try {
    const sessionId = await createSession(app);
    const task = tasks.insert({ sessionId, agentId: null, jobId: "artifact-seven-day", command: "test" });
    tasks.finishByJobId(task.jobId, "done", { exitCode: 0, outputBytes: 0 });
    await app.request("/v1/settings/context", {
      method: "PUT", headers: auth,
      body: JSON.stringify({ compactionEnabled: true, artifactRetentionDays: 7 }),
    });
    expect(await (await app.request("/v1/settings/context", { headers: auth })).json()).toMatchObject({ artifactRetentionDays: 7 });
    const now = Date.now();
    tasks.addArtifact({ taskId: task.id, path: "old", bytes: 1, createdAt: now - 8 * 86_400_000, messageId: null });
    tasks.addArtifact({ taskId: task.id, path: "fresh", bytes: 1, createdAt: now - 3 * 86_400_000, messageId: null });
    expect(await (await app.request("/v1/tasks/artifacts/prune", { method: "POST", headers: auth })).json())
      .toEqual({ scanned: 1, marked: 1, skipped: 0 });
    expect(tasks.listSteps(task.id).artifacts.map((artifact) => [artifact.path, artifact.deletedAt !== null]))
      .toEqual([["old", true], ["fresh", false]]);
  } finally {
    db.close();
  }
});

it("单行写入失败时继续标记其余产物，扫描失败时记警告", async () => {
  const { app, db, tasks } = makeHost();
  try {
    const sessionId = await createSession(app);
    const task = tasks.insert({ sessionId, agentId: null, jobId: "artifact-error", command: "test" });
    tasks.finishByJobId(task.jobId, "done", { exitCode: 0, outputBytes: 0 });
    for (const path of ["first.txt", "second.txt"]) {
      tasks.addArtifact({ taskId: task.id, path, bytes: 1, createdAt: 0, messageId: null });
    }
    const warnings: string[] = [];
    const logger = { info() {}, warn(message: string) { warnings.push(message); } };
    let attempts = 0;
    expect(pruneTaskArtifacts({ logger, tasks: { ...tasks, markArtifactDeleted(id, now) {
      if (++attempts === 1) throw new Error("fixture");
      return tasks.markArtifactDeleted(id, now);
    } } })).toEqual({ scanned: 2, marked: 1, skipped: 1 });
    expect(pruneTaskArtifacts({ logger, tasks: { ...tasks, listExpiredArtifacts() { throw new Error("fixture"); } } }))
      .toEqual({ scanned: 0, marked: 0, skipped: 0 });
    expect(warnings).toEqual(["标记过期产物失败", "扫描过期产物失败"]);
  } finally {
    db.close();
  }
});

/**
 * 5 秒后才转后台的命令。
 *
 * 步骤只在"这一轮起了后台任务"时才记账，所以这条用例必须真的等过 5 秒窗口——
 * 拿一条秒退的命令去测，会验成一个"任务根本没建"的假现场。
 */
const LONG = 'node -e "console.log(\'bg\');setTimeout(() => {}, 60000)"';

/** 发一句话，等回合跑完（回合内的工具执行是同步收尾的，200 就代表这一轮结束了） */
async function say(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
  text: string,
): Promise<void> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ sessionId, text, clientMessageId: `m-${text}` }),
  });
  expect(res.status).toBe(200);
}

describe("任务步骤与产物（HIB-068）", () => {
  it(
    "一轮里先写文件再跑长命令：两步都记成 ok，产物只有那个文件",
    async () => {
      const content = "# 报告\n写完了\n";
      const { app, db, jobs, tasks, workspaceRoot } = makeHost({
        provider: scriptedProvider([
          toolCallEvents("call-1", "write_file", { path: "report.md", content }),
          toolCallEvents("call-2", "run_command", { command: LONG }),
          textEvents("都办好了"),
        ]),
      });
      try {
        const sessionId = await createSession(app);
        // 用户这句话同时命中"写"与"跑"两类意图：两个工具才会都被投喂
        await say(app, sessionId, "写一份报告，然后跑一下构建");

        const task = tasks.list("active")[0];
        expect(task).toBeDefined();
        if (task === undefined) return;

        const { steps, artifacts } = tasks.listSteps(task.id);
        // 写文件那一步发生在任务出现之前（先进 pending），也不能丢
        expect(steps.map((s) => s.seq)).toEqual([1, 2]);
        expect(steps.map((s) => s.toolName)).toEqual(["write_file", "run_command"]);
        expect(steps.map((s) => s.status)).toEqual(["ok", "ok"]);
        // 标签是"动作 · 目标"，和审批卡/工具卡是同一份词表
        expect(steps[0]?.label).toContain("写文件");
        expect(steps[0]?.label).toContain("report.md");
        expect(steps[1]?.label).toContain("运行命令");
        // 耗时来自真实的开始/结束时刻，不是 0
        expect((steps[1]?.finishedAt ?? 0) - (steps[1]?.startedAt ?? 0)).toBeGreaterThan(0);
        // 这一步的 message_id 也落库：以后要从步骤反查是哪条消息干的
        expect(steps[0]?.messageId).not.toBeNull();
        // B0：两步属于同一轮，都记着那个 run_id——任务详情的「撤销这个任务的所有改动」
        // 就是靠它反查文件快照的
        const stepRuns = new Set(steps.map((s) => s.runId));
        expect(stepRuns.size).toBe(1);
        expect([...stepRuns][0]).toBeTruthy();

        // 产物：只有写入的那个文件；run_command 不产生产物（它碰了什么我们不知道）
        expect(artifacts).toHaveLength(1);
        expect(artifacts[0]?.path).toBe(join(workspaceRoot, "report.md"));
        expect(artifacts[0]?.bytes).toBe(Buffer.byteLength(content, "utf8"));
        // 真的写到磁盘上了，不只是记了一笔
        expect(readFileSync(artifacts[0]?.path ?? "", "utf8")).toBe(content);

        // 进行中的任务照常能读到步骤：用户点开一条正在跑的任务必须看得见这几步
        const res = await app.request(`/v1/tasks/${task.id}/steps`, { headers: auth });
        expect(res.status).toBe(200);
        const body = TaskSteps.parse(await res.json());
        expect(body.steps.map((s) => s.toolName)).toEqual(["write_file", "run_command"]);
        expect(body.artifacts).toHaveLength(1);
        expect(body.artifacts[0]?.path).toBe(join(workspaceRoot, "report.md"));
      } finally {
        jobs.stopAll();
        db.close();
      }
    },
    30_000,
  );

  it(
    "拒绝与失败也各记一步：状态分别是 denied 和 error，不会一律写成 ok",
    async () => {
      const { app, db, jobs, tasks } = makeHost({
        provider: scriptedProvider([
          // 先起一条后台任务，才有任务可以挂步骤
          toolCallEvents("call-1", "run_command", { command: LONG }),
          // shutdown 命中"明确禁止"：直接拒，不给审批机会，也永远不会真的执行
          toolCallEvents("call-2", "run_command", { command: "shutdown /s" }),
          // 秒退且非 0：工具回 isError，这一轮的步骤状态必须是 error
          toolCallEvents("call-3", "run_command", { command: 'node -e "process.exit(1)"' }),
          textEvents("跑完了"),
        ]),
      });
      try {
        const sessionId = await createSession(app);
        await say(app, sessionId, "跑构建、关机、再跑一条会失败的测试");

        const task = tasks.list("active")[0];
        expect(task).toBeDefined();
        if (task === undefined) return;

        const { steps } = tasks.listSteps(task.id);
        expect(steps.map((s) => s.seq)).toEqual([1, 2, 3]);
        expect(steps.map((s) => s.status)).toEqual(["ok", "denied", "error"]);
        // 驳回的原因写在 note 里：界面悬停就能看到"为什么这一步没跑"
        expect(steps[1]?.note).toContain("禁止");
        expect(steps[2]?.note).toContain("退出码 1");
        // 只有第一步真的写了东西，产物为空（run_command 不产生产物）
        expect(tasks.listSteps(task.id).artifacts).toEqual([]);
      } finally {
        jobs.stopAll();
        db.close();
      }
    },
    30_000,
  );

  it("这一轮没起后台任务就不记账：普通对话的工具卡片已经说清楚了", async () => {
    const { app, db, tasks } = makeHost({
      provider: scriptedProvider([
        toolCallEvents("call-1", "write_file", { path: "note.md", content: "x" }),
        textEvents("写好了"),
      ]),
    });
    try {
      const sessionId = await createSession(app);
      await say(app, sessionId, "写个 note.md");

      // 工具真的跑了、文件真的写了，但没有后台任务，步骤表就该是空的
      expect(tasks.list("all")).toEqual([]);
      const counts = db
        .prepare("SELECT (SELECT COUNT(*) FROM task_steps) AS steps, (SELECT COUNT(*) FROM task_artifacts) AS artifacts")
        .get() as { steps: number; artifacts: number };
      expect(counts).toEqual({ steps: 0, artifacts: 0 });
    } finally {
      db.close();
    }
  });

  it("未知任务的步骤接口是 404，而不是一个空列表", async () => {
    const { app, db } = makeHost();
    try {
      const res = await app.request("/v1/tasks/not-a-task/steps", { headers: auth });
      expect(res.status).toBe(404);
      expect(ProblemBody.parse(await res.json()).code).toBe("NOT_FOUND");
    } finally {
      db.close();
    }
  });
});
