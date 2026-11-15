import { describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";
import { createTaskRunsRepo } from "../src/tasks.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const session = createSessionsRepo(db).create({ agentId: "default" });
  const tasks = createTaskRunsRepo(db);
  return { db, session, tasks };
}

/** 把 created_at 钉死：列表顺序不该依赖两次 insert 之间的毫秒差 */
function age(db: Db, id: string, createdAt: number): void {
  db.prepare("UPDATE task_runs SET created_at = ? WHERE id = ?").run(createdAt, id);
}

describe("任务台账", () => {
  it("插入后能读回完整字段，初始状态是 running", () => {
    const { db, session, tasks } = setup();
    const row = tasks.insert({
      sessionId: session.id,
      agentId: "agent-1",
      jobId: "job-1",
      command: "npm test\nnpm run build",
    });

    const back = tasks.get(row.id);
    expect(back).toBeDefined();
    expect(back?.sessionId).toBe(session.id);
    expect(back?.agentId).toBe("agent-1");
    expect(back?.jobId).toBe("job-1");
    expect(back?.command).toBe("npm test\nnpm run build");
    expect(back?.status).toBe("running");
    expect(back?.exitCode).toBeNull();
    expect(back?.finishedAt).toBeNull();
    expect(back?.outputBytes).toBe(0);
    expect(tasks.getByJobId("job-1")?.id).toBe(row.id);
    db.close();
  });

  it("active/done/all 三种筛选与倒序：列表先给用户最近的任务", () => {
    const { db, session, tasks } = setup();
    const running = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-run", command: "sleep" });
    const done = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-done", command: "echo ok" });
    const failed = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-fail", command: "false" });
    age(db, running.id, 3_000);
    age(db, done.id, 2_000);
    age(db, failed.id, 1_000);
    taskFinish(tasks, "j-done", "done", 0, 12);
    taskFinish(tasks, "j-fail", "failed", 1, 0);

    expect(tasks.list("active").map((r) => r.id)).toEqual([running.id]);
    expect(tasks.list("done").map((r) => r.id)).toEqual([done.id, failed.id]);
    expect(tasks.list("all").map((r) => r.id)).toEqual([running.id, done.id, failed.id]);
    // limit 只裁条数，状态条件不能被裁松
    expect(tasks.list("done", 1).map((r) => r.id)).toEqual([done.id]);
    db.close();
  });

  it("finishByJobId 只允许 running → 终态一次，重复通知不改写结论", () => {
    const { db, session, tasks } = setup();
    const row = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-1", command: "npm test" });

    expect(tasks.finishByJobId("j-1", "failed", { exitCode: 2, outputBytes: 1024 })).toBe(true);
    const finished = tasks.get(row.id);
    expect(finished?.status).toBe("failed");
    expect(finished?.exitCode).toBe(2);
    expect(finished?.outputBytes).toBe(1024);
    expect(finished?.finishedAt).not.toBeNull();

    // close 事件第二次到达 / kill 与超时前后脚：不能把 failed 改成 done
    expect(tasks.finishByJobId("j-1", "done", { exitCode: 0, outputBytes: 0 })).toBe(false);
    expect(tasks.get(row.id)?.status).toBe("failed");
    expect(tasks.get(row.id)?.exitCode).toBe(2);
    db.close();
  });

  it("启动清理只把 running 标 interrupted：终态任务不受影响", () => {
    const { db, session, tasks } = setup();
    const running = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-run", command: "build" });
    const done = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-done", command: "echo" });
    tasks.finishByJobId("j-done", "done", { exitCode: 0, outputBytes: 2 });

    expect(tasks.interruptRunning()).toBe(1);
    const interrupted = tasks.get(running.id);
    expect(interrupted?.status).toBe("interrupted");
    expect(interrupted?.finishedAt).not.toBeNull();
    // 旧的 finished_at 与退出码不能被启动清理抹掉
    const old = tasks.get(done.id);
    expect(old?.status).toBe("done");
    expect(old?.exitCode).toBe(0);
    // 幂等：第二次没有 running 可标
    expect(tasks.interruptRunning()).toBe(0);
    db.close();
  });

  it("同一个 job 只能落一条任务：UNIQUE 直接报错", () => {
    const { db, session, tasks } = setup();
    tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-dup", command: "a" });
    expect(() =>
      tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-dup", command: "a" }),
    ).toThrow(/UNIQUE/);
    db.close();
  });
});

/** 测试里的小包装：让上面的用例读起来只关心"结局" */
function taskFinish(
  tasks: ReturnType<typeof createTaskRunsRepo>,
  jobId: string,
  status: "done" | "failed" | "killed",
  exitCode: number,
  outputBytes: number,
): void {
  tasks.finishByJobId(jobId, status, { exitCode, outputBytes });
}
