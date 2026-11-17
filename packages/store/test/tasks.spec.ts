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

  it("续跑落一条新行并指回老行；老行只加计数，不被改写", () => {
    const { db, session, tasks } = setup();
    const first = tasks.insert({ sessionId: session.id, agentId: "agent-1", jobId: "j-1", command: "npm run build" });
    tasks.interruptRunning();

    const second = tasks.markResumed(first.id, {
      sessionId: session.id,
      agentId: "agent-1",
      jobId: "j-2",
      command: "npm run build",
    });

    // 新行是 running 的另一条任务：输出、退出码、耗时都要重新记
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe("running");
    expect(second.command).toBe("npm run build");
    expect(second.resumedFrom).toBe(first.id);
    expect(second.resumeCount).toBe(1);
    expect(second.finishedAt).toBeNull();

    // 老行仍然是 interrupted：它当时确实是被打断的，不能因为有人续跑就改成"跑完了"
    const old = tasks.get(first.id);
    expect(old?.status).toBe("interrupted");
    expect(old?.resumeCount).toBe(1);
    expect(old?.resumedFrom).toBeNull();

    // 同一个 job 不能被记两次：续跑一定换了新 job id
    expect(() =>
      tasks.markResumed(first.id, { sessionId: session.id, agentId: "agent-1", jobId: "j-2", command: "x" }),
    ).toThrow(/UNIQUE/);
    db.close();
  });

  it("续跑次数沿链累加：第三次之后链手就是 3", () => {
    const { db, session, tasks } = setup();
    let row = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-1", command: "build" });
    for (let i = 2; i <= 4; i += 1) {
      tasks.interruptRunning();
      row = tasks.markResumed(row.id, {
        sessionId: session.id,
        agentId: null,
        jobId: `j-${i}`,
        command: "build",
      });
    }
    expect(row.resumeCount).toBe(3);
    // 计数只往上加：老行的历史次数不会被下一次续跑抹掉
    expect(tasks.get(row.resumedFrom ?? "")?.resumeCount).toBe(3);
    db.close();
  });

  it("resumeChain 从链中间查也给出整条链，按时间正序", () => {
    const { db, session, tasks } = setup();
    const first = tasks.insert({ sessionId: session.id, agentId: null, jobId: "j-1", command: "build" });
    age(db, first.id, 1_000);
    tasks.interruptRunning();
    const second = tasks.markResumed(first.id, { sessionId: session.id, agentId: null, jobId: "j-2", command: "build" });
    age(db, second.id, 2_000);
    tasks.interruptRunning();
    const third = tasks.markResumed(second.id, { sessionId: session.id, agentId: null, jobId: "j-3", command: "build" });
    age(db, third.id, 3_000);

    expect(tasks.resumeChain(second.id).map((r) => r.jobId)).toEqual(["j-1", "j-2", "j-3"]);
    expect(tasks.resumeChain(first.id).map((r) => r.jobId)).toEqual(["j-1", "j-2", "j-3"]);
    expect(tasks.resumeChain(third.id).map((r) => r.jobId)).toEqual(["j-1", "j-2", "j-3"]);
    // 首跑的任务自成一条链；不存在的 id 给空数组而不是抛错
    expect(tasks.resumeChain(first.id)[0]?.resumedFrom).toBeNull();
    expect(tasks.resumeChain("nope")).toEqual([]);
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
