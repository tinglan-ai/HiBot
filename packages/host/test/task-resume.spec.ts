import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MAX_TASK_RESUMES,
  ResumeTaskResult,
  TASK_RESUME_LIMIT_DETAIL,
  TaskList,
} from "@hibot/protocol";
import { auth, createSession, makeHost } from "./helpers.js";

const ProblemBody = z.object({ code: z.string(), detail: z.string() });

/** 起一条立刻结束的命令：验"续跑真的把命令跑起来了"，同时不在这里留孤儿进程 */
const FAST = 'node -e "console.log(1)"';

/** 等条件成立。子进程的 close 事件是异步的，靠 sleep 猜时长迟早 flaky */
async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${what}`);
}

async function resume(
  app: ReturnType<typeof makeHost>["app"],
  taskId: string,
  body?: unknown,
): Promise<Response> {
  // Hono 的 request() 可能是同步 Response 也可能是 Promise：统一 await 成一种
  return await app.request(`/v1/tasks/${taskId}/resume`, {
    method: "POST",
    headers: auth,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("任务续跑（M3 断点续跑）", () => {
  it("只有被宿主重启打断的任务能续跑：running / 已完成 / 不存在都不行", async () => {
    const { app, db, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      const running = tasks.insert({ sessionId, agentId: null, jobId: "j-run", command: FAST });
      const done = tasks.insert({ sessionId, agentId: null, jobId: "j-done", command: FAST });
      tasks.finishByJobId("j-done", "done", { exitCode: 0, outputBytes: 0 });

      const missing = await resume(app, "nope", { confirm: true });
      expect(missing.status).toBe(404);
      expect(ProblemBody.parse(await missing.json()).code).toBe("NOT_FOUND");

      // 这个接口会起进程，必须在鉴权中间件之后挂载：没带令牌一律 401。
      // app.ts 顶部那几处"新批次"挂载点在中间件之前，挂错地方等于把这里放成免鉴权。
      const anonymous = await app.request(`/v1/tasks/${running.id}/resume`, { method: "POST" });
      expect(anonymous.status).toBe(401);

      const onRunning = await resume(app, running.id, { confirm: true });
      expect(onRunning.status).toBe(409);
      expect(ProblemBody.parse(await onRunning.json()).code).toBe("TASK_NOT_RESUMABLE");

      const onDone = await resume(app, done.id, { confirm: true });
      expect(onDone.status).toBe(409);
      expect(ProblemBody.parse(await onDone.json()).code).toBe("TASK_NOT_RESUMABLE");
    } finally {
      db.close();
    }
  });

  it("不可自动续跑：不带 confirm 回 409 且一个进程都不起；带了才真的起", async () => {
    const { app, db, jobs, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      const old = tasks.insert({ sessionId, agentId: "default", jobId: "j-old", command: FAST });
      tasks.interruptRunning();
      expect(tasks.get(old.id)?.status).toBe("interrupted");

      // 没确认：拒绝，而且**不能**顺手起一个进程——那正是"重复副作用"的来源
      const refused = await resume(app, old.id);
      expect(refused.status).toBe(409);
      const problem = ProblemBody.parse(await refused.json());
      expect(problem.code).toBe("TASK_NOT_RESUMABLE");
      expect(problem.detail).toContain("再做一遍");
      expect(jobs.list()).toHaveLength(0);
      // 被拒之后老任务还在原地，没有多出记录
      expect(tasks.list("all")).toHaveLength(1);

      // confirm: false 与不带等义：假值不算确认
      const explicitFalse = await resume(app, old.id, { confirm: false });
      expect(explicitFalse.status).toBe(409);
      expect(jobs.list()).toHaveLength(0);

      const accepted = await resume(app, old.id, { confirm: true });
      expect(accepted.status).toBe(200);
      const created = ResumeTaskResult.parse(await accepted.json()).task;

      // 新任务：新 job、新记录，指回老任务
      expect(created.id).not.toBe(old.id);
      expect(created.jobId).not.toBe(old.jobId);
      expect(created.status).toBe("running");
      expect(created.resumedFrom).toBe(old.id);
      expect(created.resumeCount).toBe(1);
      expect(created.command).toBe(FAST);
      // 分档进协议：不可不经确认就重跑
      expect(created.resumable).toBe(false);

      // 老记录不被改写：它当时确实是被打断的
      const after = tasks.get(old.id);
      expect(after?.status).toBe("interrupted");
      expect(after?.resumeCount).toBe(1);

      // 新进程真的跑起来了，且结果落在新那条上，老那条的终态不被覆盖
      const finished = await waitFor(
        () => (tasks.get(created.id)?.status === "done" ? tasks.get(created.id) : undefined),
        "续跑出来的任务跑完",
      );
      expect(finished.exitCode).toBe(0);
      expect(finished.outputBytes).toBeGreaterThan(0);
      expect(tasks.get(old.id)?.status).toBe("interrupted");

      const list = TaskList.parse(
        await (await app.request("/v1/tasks?status=all", { headers: auth })).json(),
      ).tasks;
      expect(list).toHaveLength(2);
      expect(list.find((t) => t.id === created.id)?.resumedFrom).toBe(old.id);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it("只读档下不起进程：点了也只告诉用户先放宽权限", async () => {
    const { app, db, jobs, tasks } = makeHost({ tier: "readonly" });
    try {
      const sessionId = await createSession(app);
      const old = tasks.insert({ sessionId, agentId: null, jobId: "j-old", command: FAST });
      tasks.interruptRunning();

      const res = await resume(app, old.id, { confirm: true });
      expect(res.status).toBe(409);
      expect(ProblemBody.parse(await res.json()).detail).toContain("只读档");
      // 关键：一个进程都没起。只读是承诺，不能因为"用户点了一下"就破例
      expect(jobs.list()).toHaveLength(0);
      expect(tasks.list("all")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("同一条被中断的任务只能续一次：第二次点回 409，不会起第二个进程", async () => {
    const { app, db, jobs, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      const old = tasks.insert({ sessionId, agentId: null, jobId: "j-old", command: FAST });
      tasks.interruptRunning();

      expect((await resume(app, old.id, { confirm: true })).status).toBe(200);
      const again = await resume(app, old.id, { confirm: true });
      expect(again.status).toBe(409);
      expect(ProblemBody.parse(await again.json()).detail).toContain("已经重新开始过");
      expect(jobs.list()).toHaveLength(1);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it(`到 ${MAX_TASK_RESUMES} 次上限就不再起进程，只说先看看到底卡在哪`, async () => {
    const { app, db, jobs, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      let row = tasks.insert({ sessionId, agentId: null, jobId: "j-0", command: FAST });
      // 直接把链搭到上限：这里验的是"到顶之后"的行为，不必真的重跑三条命令
      for (let i = 1; i <= MAX_TASK_RESUMES; i += 1) {
        tasks.interruptRunning();
        row = tasks.markResumed(row.id, {
          sessionId,
          agentId: null,
          jobId: `j-${i}`,
          command: FAST,
        });
      }
      tasks.interruptRunning();
      expect(tasks.get(row.id)?.resumeCount).toBe(MAX_TASK_RESUMES);

      const res = await resume(app, row.id, { confirm: true });
      expect(res.status).toBe(409);
      expect(ProblemBody.parse(await res.json()).detail).toBe(TASK_RESUME_LIMIT_DETAIL);
      expect(jobs.list()).toHaveLength(0);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it("命令原文是空的脏数据不会让它起一个空进程", async () => {
    const { app, db, jobs, tasks } = makeHost();
    try {
      const sessionId = await createSession(app);
      // 命令是 NOT NULL，但历史数据允许是空白串——重跑它等于起一个什么都不做的 shell
      const old = tasks.insert({ sessionId, agentId: null, jobId: "j-blank", command: "   " });
      tasks.interruptRunning();
      const res = await resume(app, old.id, { confirm: true });
      expect(res.status).toBe(409);
      expect(jobs.list()).toHaveLength(0);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });
});
