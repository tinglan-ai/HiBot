import { allRows, getRow, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 任务中心的一行：一次真正转到后台的 run_command。
 *
 * 只记"任务的骨架"，不复制输出。输出在 JobService 的内存缓冲里，
 * 那是有上限的（25.6 万字符）；任务表要回答的是"跑过什么、结果如何"，
 * 它在重启后仍然有意义，而旧输出本来就已经不可读。
 */
export type TaskRunStatus = "running" | "done" | "failed" | "killed" | "interrupted";

/** 结束状态：写进去之后不允许再被别的路径改写。 */
export type TaskRunTerminalStatus = Exclude<TaskRunStatus, "running" | "interrupted">;

export interface TaskRunRow {
  id: string;
  sessionId: string;
  agentId: string | null;
  jobId: string;
  command: string;
  status: TaskRunStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  outputBytes: number;
}

interface RawTaskRun {
  id: string;
  session_id: string;
  agent_id: string | null;
  job_id: string;
  command: string;
  status: TaskRunStatus;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  exit_code: number | null;
  output_bytes: number;
}

const toRow = (r: RawTaskRun): TaskRunRow => ({
  id: r.id,
  sessionId: r.session_id,
  agentId: r.agent_id ?? null,
  jobId: r.job_id,
  command: r.command,
  status: r.status,
  createdAt: r.created_at,
  startedAt: r.started_at ?? null,
  finishedAt: r.finished_at ?? null,
  exitCode: r.exit_code ?? null,
  outputBytes: r.output_bytes,
});

export type TaskListKind = "active" | "done" | "all";

export interface TaskRunInput {
  sessionId: string;
  agentId: string | null;
  jobId: string;
  command: string;
}

export function createTaskRunsRepo(db: Db) {
  return {
    /**
     * 落一条正在跑的任务。
     *
     * jobId 有 UNIQUE：同一条命令的同一份结果被处理两次是程序错误，
     * 在这里撞出来比悄悄多一行"跑了两次"好查。
     */
    insert(input: TaskRunInput): TaskRunRow {
      const id = newId();
      const now = Date.now();
      db.prepare(
        `INSERT INTO task_runs (id, session_id, agent_id, job_id, command, status, created_at, started_at,
                                 finished_at, exit_code, output_bytes)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL, NULL, 0)`,
      ).run(id, input.sessionId, input.agentId, input.jobId, input.command, now, now);
      return this.get(id) as TaskRunRow;
    },

    get(id: string): TaskRunRow | undefined {
      const raw = getRow<RawTaskRun>(db, "SELECT * FROM task_runs WHERE id = ?", id);
      return raw ? toRow(raw) : undefined;
    },

    /** 子进程的 close 事件只知道 jobId：任务 id 是界面才知道的东西 */
    getByJobId(jobId: string): TaskRunRow | undefined {
      const raw = getRow<RawTaskRun>(db, "SELECT * FROM task_runs WHERE job_id = ?", jobId);
      return raw ? toRow(raw) : undefined;
    },

    /**
     * 列表。active = 还在跑，done = 所有终态（含失败/停止/重启中断），all = 全部。
     *
     * 必须倒序：用户打开任务中心先想知道"我刚才让它跑的那个怎么样了"。
     * limit 只限制条数，不放宽状态条件——"最近 20 个进行中"比"最近 20 个里挑进行中"诚实。
     */
    list(kind: TaskListKind, limit = 50): TaskRunRow[] {
      const where = kind === "active" ? "WHERE status = 'running'" : kind === "done" ? "WHERE status <> 'running'" : "";
      return allRows<RawTaskRun>(
        db,
        `SELECT * FROM task_runs ${where} ORDER BY created_at DESC LIMIT ?`,
        limit,
      ).map(toRow);
    },

    /**
     * 结束一条任务。只接受 running → 终态：
     * 重复的 close 事件、用户 kill 与超时前后脚到达，都不能把结论改写第二次。
     */
    finishByJobId(
      jobId: string,
      status: TaskRunTerminalStatus,
      input: { exitCode: number | null; outputBytes: number },
    ): boolean {
      const result = db
        .prepare(
          `UPDATE task_runs
              SET status = ?, finished_at = ?, exit_code = ?, output_bytes = ?
            WHERE job_id = ? AND status = 'running'`,
        )
        .run(status, Date.now(), input.exitCode, input.outputBytes, jobId);
      return Number(result.changes) > 0;
    },

    /**
     * 宿主启动时调用：上一个进程里的 running 任务已经不可能还活着。
     *
     * 为什么标 interrupted 而不是 failed：用户没让它失败，进程是被关掉的；
     * 为什么不能保留 running：它的 JobService 已经没了，再显示"运行中"就是撒谎。
     */
    interruptRunning(): number {
      const result = db
        .prepare("UPDATE task_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
        .run(Date.now());
      return Number(result.changes);
    },
  };
}
