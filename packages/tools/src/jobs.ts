/**
 * 后台命令管理：spawn 之后立刻交出 jobId，输出边跑边攒，超时 / 超限 / 杀进程都在这兜住。
 *
 * 为什么终态只在 close 事件里落：kill() 只是"喊杀"，进程可能还在收尾写盘。
 * 早一步把 status 写成 killed，调用方就会拿着一个没死透的作业当已结束用。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { JobService, JobSnapshot, JobStatus } from "./types.js";

/** 256000 字符：够模型读一大段构建日志，又不至于让几个 job 把内存撑爆 */
const DEFAULT_MAX_OUTPUT_CHARS = 256_000;
/** 只留最近 20 个结束的 job：够回头查几条，又不至于无限攒 */
const DEFAULT_KEEP_FINISHED = 20;
/** 10 分钟杀树：run_command 自身超时也是这个量级，比这还长的基本是挂死了 */
const DEFAULT_TIMEOUT_MS = 600_000;

interface Job {
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  status: JobStatus;
  exitCode: number | null;
  output: string;
  /** 输出字节数：按实际写进缓冲的那部分累计，截断后不再增长 */
  outputBytes: number;
  truncated: boolean;
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** 已经喊过杀，close 到时按这个写终态；null 表示进程自己退的 */
  pending: "killed" | "timedOut" | null;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function snapshotOf(job: Job): JobSnapshot {
  return {
    id: job.id,
    command: job.command,
    cwd: job.cwd,
    startedAt: job.startedAt,
    status: job.status,
    exitCode: job.exitCode,
    outputChars: job.output.length,
    outputBytes: job.outputBytes,
    truncated: job.truncated,
  };
}

/** Windows 没有进程组，只能靠 taskkill /T 收子进程；其它平台靠 detached 建的进程组 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/**
 * 后台命令服务。
 *
 * 放在 tools 包里而不是 host：run_command 就在这个包里，它必须能直接拿到执行环境；
 * 让 host 注入一份实现、tools 再留一份接口，迟早出现"两边字段慢慢对不上"。
 * 宿主只负责生命周期（close 时 stopAll）和日志。
 */
export function createJobService(options: { maxOutputChars?: number; keepFinished?: number } = {}): JobService {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const keepFinished = Math.max(0, options.keepFinished ?? DEFAULT_KEEP_FINISHED);
  const jobs = new Map<string, Job>();
  /** 终态监听者。宿主用它在 job 结束时把 task_runs 从 running 改成终态 */
  const settledListeners = new Set<(snapshot: JobSnapshot) => void>();

  /**
   * 淘汰结束的 job，留最近的 keepFinished 个。
   * 先数总数再删：边扫边删会把"刚结束的那个"当成第 keepFinished+1 个删掉，留下最旧的。
   */
  function sweep(): void {
    let finished = 0;
    for (const job of jobs.values()) {
      if (job.status !== "running") finished += 1;
    }

    let rank = 0;
    for (const [id, job] of jobs) {
      // 还在跑的一律不淘汰：淘汰了它的输出就再也没人读得到
      if (job.status === "running") continue;
      rank += 1;
      // Map 按插入序迭代，rank 越小越旧，排名在前面的才是该走的
      if (finished - rank >= keepFinished) jobs.delete(id);
    }
  }

  /** 第一次终态生效后就不再改写：error 与 close 谁先到都行，后到的那个不该翻结论 */
  function settle(job: Job, status: JobStatus): void {
    if (job.status !== "running") return;
    job.status = status;
    if (job.timer !== undefined) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    // 先通知再 sweep：监听者拿到的快照必须还在，且必须是最终状态
    const snapshot = snapshotOf(job);
    for (const listener of settledListeners) listener(snapshot);
    sweep();
  }

  /** 喊停。返回是否真发出了信号：重复喊停（超时与用户 kill 前后脚到）不算新动作 */
  function requestStop(job: Job, status: "killed" | "timedOut"): boolean {
    if (job.status !== "running" || job.pending !== null) return false;
    job.pending = status;
    killTree(job.child);
    return true;
  }

  return {
    start(input) {
      // cwd 不存在时 spawn 只会异步给个 error，调用方拿到的却是一个"成功"的 jobId；
      // 在这里当场抛，错误才落在调用栈上
      if (!isDir(input.cwd)) throw new Error(`工作目录不存在：${input.cwd}`);

      const child = spawn(input.command, {
        shell: true,
        cwd: input.cwd,
        windowsHide: true,
        // Windows 没有进程组，靠 taskkill /T 收子进程；其它平台用 detached 建新组
        detached: process.platform !== "win32",
      });

      const job: Job = {
        id: randomUUID(),
        command: input.command,
        cwd: input.cwd,
        startedAt: Date.now(),
        status: "running",
        exitCode: null,
        output: "",
        outputBytes: 0,
        truncated: false,
        child,
        timer: undefined,
        pending: null,
      };
      jobs.set(job.id, job);

      // 用 setEncoding 而不是 chunk.toString()：多字节字符被管道切断时不会解出半个字
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");

      const collect = (chunk: string): void => {
        // 超上限只停止累积，不杀进程：输出多不代表命令有病
        const room = maxOutputChars - job.output.length;
        if (room <= 0) {
          job.truncated = true;
          return;
        }
        const take = chunk.length > room ? chunk.slice(0, room) : chunk;
        job.output += take;
        // 按真正留下的那段算字节数：UTF-8 下一个汉字 3 字节，字符数和字节数不是一回事
        job.outputBytes += Buffer.byteLength(take, "utf8");
        if (chunk.length > room) job.truncated = true;
      };
      // stdout 与 stderr 共用一个累积器：模型要的是"事情按什么顺序发生"，分开反而要它自己拼
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);

      job.timer = setTimeout(() => requestStop(job, "timedOut"), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      child.on("error", () => settle(job, "exited"));
      child.on("close", (code) => {
        job.exitCode = code;
        settle(job, job.pending ?? "exited");
      });

      return snapshotOf(job);
    },

    get(id) {
      const job = jobs.get(id);
      return job === undefined ? null : snapshotOf(job);
    },

    read(id, offset = 0) {
      const job = jobs.get(id);
      if (job === undefined) return null;
      // 负 offset 当 0；越界时 slice 自然给空串，nextOffset 就停在调用方给的位置——
      // 调用方不用特判"我是不是读太快了"
      const from = offset > 0 ? offset : 0;
      const chunk = job.output.slice(from);
      return { snapshot: snapshotOf(job), chunk, nextOffset: from + chunk.length };
    },

    kill(id) {
      const job = jobs.get(id);
      return job !== undefined && requestStop(job, "killed");
    },

    list() {
      return [...jobs.values()].map((job) => snapshotOf(job));
    },

    stopAll() {
      for (const job of jobs.values()) requestStop(job, "killed");
    },

    onSettled(listener) {
      settledListeners.add(listener);
      return () => {
        settledListeners.delete(listener);
      };
    },
  };
}
