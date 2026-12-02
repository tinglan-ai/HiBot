import { describe, expect, it } from "vitest";
import { z } from "zod";
import { JobOutput, JobSummary, KillJobResult } from "@hibot/protocol";
import { auth, makeHost } from "./helpers.js";

/** 先吐一行输出、然后一直活着的命令：列表、读输出、kill 三个接口都用得上 */
const LONG = 'node -e "console.log(1);setInterval(() => {}, 1000)"';

/** 等条件成立。子进程的输出是异步到的，靠 sleep 猜时长迟早 flaky */
async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${what}`);
}

const JobListResponse = z.object({ jobs: JobSummary.array() });
const ProblemBody = z.object({ code: z.string() });

describe("后台任务接口", () => {
  it("列表能看到在跑的任务，读输出能拿到已产生的内容", async () => {
    const { app, jobs, workspaceRoot, db } = makeHost();
    const job = jobs.start({ command: LONG, cwd: workspaceRoot });
    try {
      // 先等输出真的出现，否则这条用例只是在测"空字符串等于空字符串"
      await waitFor(
        () => ((jobs.get(job.id)?.outputChars ?? 0) > 0 ? true : undefined),
        "任务产生输出",
      );

      const listRes = await app.request("/v1/jobs", { headers: auth });
      expect(listRes.status).toBe(200);
      const listing = JobListResponse.parse(await listRes.json());
      const mine = listing.jobs.find((j) => j.id === job.id);
      expect(mine?.status).toBe("running");
      expect(mine?.command).toBe(LONG);

      const readRes = await app.request(`/v1/jobs/${job.id}`, { headers: auth });
      expect(readRes.status).toBe(200);
      const output = JobOutput.parse(await readRes.json());
      expect(output.chunk).toContain("1");
      // nextOffset 是客户端下次要带的值：它必须等于"已经读到哪"
      expect(output.nextOffset).toBe(output.snapshot.outputChars);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it("offset 非法退 0、越界钳到末尾，nextOffset 始终可继续跟", async () => {
    const { app, jobs, workspaceRoot, db } = makeHost();
    const job = jobs.start({ command: LONG, cwd: workspaceRoot });
    try {
      await waitFor(
        () => ((jobs.get(job.id)?.outputChars ?? 0) > 0 ? true : undefined),
        "任务产生输出",
      );

      const read = async (offset: string) => {
        const res = await app.request(`/v1/jobs/${job.id}?offset=${offset}`, { headers: auth });
        expect(res.status).toBe(200);
        return JobOutput.parse(await res.json());
      };

      // 负数当 0：从头读，能拿到全量
      const negative = await read("-5");
      expect(negative.chunk).toContain("1");
      expect(negative.nextOffset).toBe(negative.snapshot.outputChars);

      // 非法值也退 0，而不是 400——客户端把游标弄坏了，给全量它能自己恢复
      const malformed = await read("abc");
      expect(malformed.chunk).toContain("1");

      // 越界钳到末尾：chunk 为空，nextOffset 停在当前长度，而不是那个离谱的数
      const beyond = await read("999999");
      expect(beyond.chunk).toBe("");
      expect(beyond.nextOffset).toBe(beyond.snapshot.outputChars);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it("kill 之后状态变 killed，重复 kill 返回 false 而不是报错", async () => {
    const { app, jobs, workspaceRoot, db } = makeHost();
    const job = jobs.start({ command: LONG, cwd: workspaceRoot });
    try {
      await waitFor(
        () => ((jobs.get(job.id)?.outputChars ?? 0) > 0 ? true : undefined),
        "任务产生输出",
      );

      const res = await app.request(`/v1/jobs/${job.id}/kill`, { method: "POST", headers: auth });
      expect(res.status).toBe(200);
      expect(KillJobResult.parse(await res.json()).killed).toBe(true);

      // 终态只在子进程 close 事件里落，所以这里要等，不能立刻断言
      const status = await waitFor(
        () => (jobs.get(job.id)?.status === "killed" ? "killed" : undefined),
        "任务进入 killed",
      );
      expect(status).toBe("killed");

      // 已经结束再点一次"停止"：返回 false，不能让界面收到错误
      const again = await app.request(`/v1/jobs/${job.id}/kill`, { method: "POST", headers: auth });
      expect(again.status).toBe(200);
      expect(KillJobResult.parse(await again.json()).killed).toBe(false);
    } finally {
      jobs.stopAll();
      db.close();
    }
  });

  it("未知任务 id 返回 404，而不是一份空输出", async () => {
    const { app, db } = makeHost();
    try {
      const res = await app.request("/v1/jobs/not-a-real-job", { headers: auth });
      expect(res.status).toBe(404);
      const problem = ProblemBody.parse(await res.json());
      expect(problem.code).toBe("NOT_FOUND");
    } finally {
      db.close();
    }
  });
});
