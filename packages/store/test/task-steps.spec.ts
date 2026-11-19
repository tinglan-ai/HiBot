import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";
import { createTaskRunsRepo } from "../src/tasks.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const session = createSessionsRepo(db).create({ agentId: "default" });
  const tasks = createTaskRunsRepo(db);
  const task = tasks.insert({ sessionId: session.id, agentId: null, jobId: "job-1", command: "npm test" });
  const step = (over: Partial<Parameters<typeof tasks.addStep>[0]> = {}) => ({
    taskId: task.id,
    messageId: "msg-1",
    toolName: "run_command",
    label: "运行命令 · npm test",
    status: "ok" as const,
    startedAt: 1_000,
    finishedAt: 1_600,
    note: "退出码 0",
    ...over,
  });
  return { db, session, tasks, task, step };
}

describe("任务步骤与产物", () => {
  it("步骤按 seq 递增，读回来保持发生顺序", () => {
    const { db, tasks, task, step } = setup();
    tasks.addStep(step({ label: "写文件 · report.md", toolName: "write_file", status: "ok" }));
    tasks.addStep(step({ label: "运行命令 · npm test" }));
    tasks.addStep(step({ label: "运行命令 · exit 1", status: "error", note: "退出码 1" }));

    const { steps } = tasks.listSteps(task.id);
    expect(steps.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(steps.map((s) => s.status)).toEqual(["ok", "ok", "error"]);
    expect(steps[0]?.label).toBe("写文件 · report.md");
    expect(steps[1]?.startedAt).toBe(1_000);
    expect(steps[1]?.finishedAt).toBe(1_600);
    expect(steps[2]?.note).toBe("退出码 1");
    // message_id 也落库：以后要从步骤反查是哪条消息干了这一步
    expect(steps[0]?.messageId).toBe("msg-1");
    db.close();
  });

  it("重复落账同一步会撞 UNIQUE，而不是悄悄多一行", () => {
    const { db, tasks, task, step } = setup();
    tasks.addStep(step());
    // 绕过 seq 自动分配，直接写一条和上面同号的：这正是"同一步记了两次"的形状
    expect(() =>
      db
        .prepare(
          `INSERT INTO task_steps (id, task_id, seq, message_id, tool_name, label, status,
                                    started_at, finished_at, note)
           VALUES ('dup', ?, 1, NULL, 'run_command', 'x', 'ok', 0, 1, NULL)`,
        )
        .run(task.id),
    ).toThrow(/UNIQUE/);
    expect(tasks.listSteps(task.id).steps).toHaveLength(1);
    db.close();
  });

  it("同一个文件被写两次只留一条产物，bytes 取最新那次", () => {
    const { db, tasks, task } = setup();
    tasks.addArtifact({ taskId: task.id, path: "/ws/report.md", bytes: 10, messageId: "msg-1" });
    tasks.addArtifact({ taskId: task.id, path: "/ws/report.md", bytes: 42, messageId: "msg-1" });
    tasks.addArtifact({ taskId: task.id, path: "/ws/other.md", bytes: 7, messageId: "msg-1" });

    const { artifacts } = tasks.listSteps(task.id);
    expect(artifacts).toHaveLength(2);
    expect(artifacts.find((a) => a.path === "/ws/report.md")?.bytes).toBe(42);
    // 保留第一次记下的时间：产物回答"这条任务产出了什么"，不是"最后一次动它是什么时候"
    expect(artifacts[0]?.createdAt).toBeGreaterThan(0);
    db.close();
  });

  it("步骤状态只认 ok/error/denied：写别的值被 CHECK 拦下", () => {
    const { db, task } = setup();
    expect(() =>
      db
        .prepare(
          `INSERT INTO task_steps (id, task_id, seq, message_id, tool_name, label, status,
                                    started_at, finished_at, note)
           VALUES ('bad', ?, 1, NULL, 'run_command', 'x', 'running', 0, 1, NULL)`,
        )
        .run(task.id),
    ).toThrow(/CHECK/);
    db.close();
  });

  it("任务被删（会话级联）时步骤与产物一起消失：没有归属的记录是垃圾", () => {
    const { db, tasks, task, session, step } = setup();
    tasks.addStep(step());
    tasks.addArtifact({ taskId: task.id, path: "/ws/report.md", bytes: 3, messageId: null });

    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    const counts = db
      .prepare("SELECT (SELECT COUNT(*) FROM task_steps) AS steps, (SELECT COUNT(*) FROM task_artifacts) AS artifacts")
      .get() as { steps: number; artifacts: number };
    expect(counts.steps).toBe(0);
    expect(counts.artifacts).toBe(0);
    db.close();
  });

  it("查不存在的任务给空数组而不是抛错：路由的 404 由 tasks.get 判", () => {
    const { db, tasks } = setup();
    expect(tasks.listSteps("nope")).toEqual({ steps: [], artifacts: [] });
    db.close();
  });
});
