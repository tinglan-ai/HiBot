import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readProcessOutputTool } from "../src/builtin-jobs.js";
import { createJobService } from "../src/jobs.js";
import type { JobSnapshot, JobService, JobStatus } from "../src/types.js";

let dir: string;
const managers: JobService[] = [];
/** createJobManager 在工具包里叫 createJobService：宿主注入给 run_command 的就是它 */
const createJobManager = createJobService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hibot-jobs-"));
});

afterEach(async () => {
  // 用例失败时也别留孤儿进程：先全停，再有限等待，等不到就交给 vitest 收尾
  for (const manager of managers) manager.stopAll();
  for (const manager of managers) {
    await waitFor(
      () => manager.list().every((job) => job.status !== "running"),
      "用例结束时收掉后台命令",
    ).catch(() => undefined);
  }
  managers.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

function makeManager(options?: { maxOutputChars?: number; keepFinished?: number }): JobService {
  const manager = createJobManager(options);
  managers.push(manager);
  return manager;
}

/** 命令一律用 node -e 造：Windows 上没有 ls/cat 这类内建，跨平台只能靠同一套可执行文件 */
const run = (code: string): string => `node -e "${code}"`;

/**
 * 轮询等待。不用固定 sleep：Windows 上从 taskkill 到 close 事件要多久没法猜，
 * 机器慢的时候固定等待就是随机失败。
 */
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 测试里需要"这里一定有值"：assert 无法收窄类型，而 `!` 会被 lint 拦下 */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("期望这里有值，实际是空");
  return value;
}

/** 状态只在 close 之后才落终态，所以"等到 status 变了"就等于"等到进程真的没了" */
async function waitForStatus(jobs: JobService, id: string, status: JobStatus): Promise<JobSnapshot> {
  await waitFor(() => jobs.get(id)?.status === status, `job ${id} 变成 ${status}`);
  const snapshot = jobs.get(id);
  if (snapshot === null) throw new Error(`job ${id} 不见了`);
  return snapshot;
}

describe("后台作业", () => {
  it("命令跑完后能读到输出和退出码", async () => {
    const jobs = makeManager();
    const job = jobs.start({ command: run("console.log('hibot-job-ok')"), cwd: dir });
    // start 不等命令：刚回来时一定是 running、且没有输出
    expect(job.status).toBe("running");
    expect(job.exitCode).toBeNull();
    expect(job.outputChars).toBe(0);

    const done = await waitForStatus(jobs, job.id, "exited");
    expect(done.exitCode).toBe(0);

    const read = jobs.read(job.id, 0);
    expect(read?.chunk).toContain("hibot-job-ok");
    expect(read?.nextOffset).toBe(read?.snapshot.outputChars);
  });

  it("按 offset 增量读，两段拼起来正好是完整输出", async () => {
    const jobs = makeManager();
    const job = jobs.start({
      command: run("console.log('alpha'); setTimeout(() => console.log('omega'), 300)"),
      cwd: dir,
    });

    const head = must(jobs.read(job.id, 0));
    // 还没打印的那行不该提前出现；nextOffset 就是"已经交付到哪"
    expect(head.chunk).not.toContain("omega");
    expect(head.nextOffset).toBe(head.chunk.length);

    await waitForStatus(jobs, job.id, "exited");

    const tail = must(jobs.read(job.id, head.nextOffset));
    expect(tail.chunk).toContain("omega");
    expect(head.chunk + tail.chunk).toContain("alpha");
    expect(tail.nextOffset).toBe(tail.snapshot.outputChars);

    // 越界读：空串 + nextOffset 停在喂进来的位置，调用方不用特判"我是不是读太快了"
    const beyond = jobs.read(job.id, tail.nextOffset + 100);
    expect(beyond?.chunk).toBe("");
    expect(beyond?.nextOffset).toBe(tail.nextOffset + 100);
  });

  it("kill 一个 60 秒的命令：status 变 killed，进程树真的没了", async () => {
    const jobs = makeManager();
    const sentinel = join(dir, "still-alive.txt").replaceAll("\\", "/");
    // 主体睡 60 秒；700 毫秒后写哨兵文件。进程树真收干净了，哨兵就不该出现
    const job = jobs.start({
      command: run(
        `setTimeout(() => {}, 60000); setTimeout(() => require('node:fs').writeFileSync('${sentinel}', 'alive'), 700)`,
      ),
      cwd: dir,
    });
    expect(job.status).toBe("running");

    expect(jobs.kill(job.id)).toBe(true);
    const done = await waitForStatus(jobs, job.id, "killed");
    expect(done.status).toBe("killed");
    // 已经结束的作业不该再收到第二次信号
    expect(jobs.kill(job.id)).toBe(false);

    // 哨兵时刻已过仍没有文件：说明死的不是只有外层 shell
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(existsSync(sentinel)).toBe(false);
  });

  it("终态只通知一次，快照带输出字节数（UTF-8，不是字符数）", async () => {
    const jobs = makeManager();
    const settled: JobSnapshot[] = [];
    const unsubscribe = jobs.onSettled((snapshot) => settled.push(snapshot));
    // 中文在 UTF-8 里 3 字节：字节数必须按 Buffer 算，不能拿 length 冒充
    const job = jobs.start({ command: run("console.log('中文')"), cwd: dir });
    const done = await waitForStatus(jobs, job.id, "exited");
    expect(done.outputBytes).toBe(Buffer.byteLength("中文\n", "utf8"));
    // close 只发生一次；监听者不该收到重复的"又结束了"
    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe("exited");
    expect(jobs.kill(job.id)).toBe(false);
    expect(settled).toHaveLength(1);
    unsubscribe();
  });

  it("超时到点杀树，status 是 timedOut 而不是 killed", async () => {
    const jobs = makeManager();
    const job = jobs.start({ command: run("setTimeout(() => {}, 60000)"), cwd: dir, timeoutMs: 200 });

    const done = await waitForStatus(jobs, job.id, "timedOut");
    expect(done.status).toBe("timedOut");
    // 超时之后用户再点停止不算新动作，也不能把结论改写成 killed
    expect(jobs.kill(job.id)).toBe(false);
    expect(jobs.get(job.id)?.status).toBe("timedOut");
  });

  it("输出超上限标 truncated，但进程照常跑完", async () => {
    const jobs = makeManager({ maxOutputChars: 1000 });
    const job = jobs.start({ command: run("process.stdout.write('x'.repeat(5000))"), cwd: dir });

    const done = await waitForStatus(jobs, job.id, "exited");
    expect(done.truncated).toBe(true);
    expect(done.outputChars).toBeLessThanOrEqual(1000);
    // 超限只停累积，不杀进程：退出码还是 0
    expect(done.exitCode).toBe(0);

    const read = jobs.read(job.id, 0);
    expect(read?.chunk).toHaveLength(1000);
    expect(read?.nextOffset).toBe(1000);
  });

  it("未知 job 给 null/false；stopAll 之后没有还在跑的", async () => {
    const jobs = makeManager();
    // 一条 job 都没有时 stopAll 也该是幂等的
    expect(() => jobs.stopAll()).not.toThrow();
    expect(jobs.get("nope")).toBeNull();
    expect(jobs.read("nope")).toBeNull();
    expect(jobs.kill("nope")).toBe(false);
    expect(jobs.list()).toEqual([]);

    const command = run("setTimeout(() => {}, 60000)");
    const first = jobs.start({ command, cwd: dir });
    const second = jobs.start({ command, cwd: dir });
    expect(jobs.list().map((job) => job.id)).toEqual([first.id, second.id]);

    jobs.stopAll();
    await waitFor(
      () => jobs.list().every((job) => job.status !== "running"),
      "stopAll 之后全部停下",
    );
    expect(jobs.list().map((job) => job.status)).toEqual(["killed", "killed"]);
  });

  it("结束的 job 只留最近 keepFinished 个，还在跑的永不淘汰", async () => {
    const jobs = makeManager({ keepFinished: 2 });
    const long = jobs.start({ command: run("setTimeout(() => {}, 60000)"), cwd: dir });

    const quick: string[] = [];
    for (const i of [0, 1, 2]) {
      const job = jobs.start({ command: run(`console.log(${i})`), cwd: dir });
      await waitForStatus(jobs, job.id, "exited");
      quick.push(job.id);
    }

    const ids = jobs.list().map((job) => job.id);
    // 还在跑的那个不能被淘汰，否则它的输出再也没人读得到
    expect(ids).toContain(long.id);
    expect(ids).toHaveLength(3);
    const oldest = quick[0] ?? "";
    const newest = quick[2] ?? "";
    expect(ids).not.toContain(oldest);
    expect(ids).toContain(newest);
    expect(jobs.get(oldest)).toBeNull();
  });

  it("cwd 不存在时当场抛，不留下一个假 job", () => {
    const jobs = makeManager();
    expect(() => jobs.start({ command: run("console.log('never')"), cwd: join(dir, "nope") })).toThrow(
      /工作目录不存在/,
    );
    expect(jobs.list()).toEqual([]);
  });

  it("读输出超过预算就截断：一次 read 不能把整个缓冲塞进上下文", async () => {
    const manager = makeManager();
    const job = manager.start({ command: run("process.stdout.write('x'.repeat(30000))"), cwd: dir });
    await waitFor(() => manager.get(job.id)?.status !== "running", "等命令输出完");

    const result = await readProcessOutputTool.execute(
      { jobId: job.id, offset: 0 },
      { workspaceRoot: dir, tier: "workspace", signal: new AbortController().signal, jobs: manager },
    );

    expect(result.truncated).toBe(true);
    // 预算 1.6 万 + 省略提示 + 状态前缀与继续读的尾巴，留一点余量
    expect(result.content.length).toBeLessThan(17_000);
    expect(result.content).toContain("省略");
  });
});
