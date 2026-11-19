import { allRows, getRow, type Db } from "./db.js";
import { newId } from "./ids.js";
import { createTaskStepsRepo } from "./task-steps.js";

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
  /** 这条任务是从哪条被中断的任务续出来的。首跑为 null */
  resumedFrom: string | null;
  /** 这条任务所在链已经续跑过几次（0 = 没续过） */
  resumeCount: number;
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
  resumed_from: string | null;
  resume_count: number;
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
  resumedFrom: r.resumed_from ?? null,
  resumeCount: r.resume_count,
});

export type TaskListKind = "active" | "done" | "all";

export interface TaskRunInput {
  sessionId: string;
  agentId: string | null;
  jobId: string;
  command: string;
}

export function createTaskRunsRepo(db: Db) {
  // 步骤与产物（HIB-068）是任务台账的另一半：同一个库、同一份连接，
  // 宿主只接一个仓储。分成两个 port 只会让调用方多记一个参数、多一条可能接错的线。
  const taskSteps = createTaskStepsRepo(db);
  return {
    ...taskSteps,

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

    /**
     * 续跑：插入一条新任务，并把老那条的续跑次数 +1。
     *
     * 为什么是"新的一行"而不是把老行改回 running：输出缓冲、退出码、耗时全换了，
     * 覆盖老行等于把"第一次跑了多久、怎么被中断的"抹掉——那恰好是复盘时要看的。
     * 新行的 resumed_from 指回老行，界面据此说"已重新开始（第 N 次）"。
     *
     * 两步必须同一个事务：只插了新行、没加计数，下次还能继续点下去；
     * 只加了计数、没插新行，则会丢掉一条正在跑的任务（进程起来了却没人记账）。
     */
    markResumed(oldId: string, newTask: TaskRunInput): TaskRunRow {
      const old = this.get(oldId);
      if (old === undefined) throw new Error(`找不到要续跑的任务：${oldId}`);
      const id = newId();
      const now = Date.now();
      const resumeCount = old.resumeCount + 1;

      db.exec("BEGIN");
      try {
        db.prepare(
          `INSERT INTO task_runs (id, session_id, agent_id, job_id, command, status, created_at, started_at,
                                  finished_at, exit_code, output_bytes, resumed_from, resume_count)
           VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL, NULL, 0, ?, ?)`,
        ).run(
          id,
          newTask.sessionId,
          newTask.agentId,
          newTask.jobId,
          newTask.command,
          now,
          now,
          oldId,
          resumeCount,
        );
        db.prepare("UPDATE task_runs SET resume_count = ? WHERE id = ?").run(resumeCount, oldId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return this.get(id) as TaskRunRow;
    },

    /**
     * 这条任务所在的整条续跑链，从最早的排到最新的。
     *
     * 先往上找到链首再往下走：一条任务只可能有一个前驱，但可能有多个后继
     * （脏数据、或者将来别的入口也来续）。按图遍历而不是假设线性，
     * 分叉的链也能查全，也不会因为环转死。返回顺序按 created_at，
     * 调用方（界面/路由）不用再排一次。
     */
    resumeChain(taskId: string): TaskRunRow[] {
      const start = this.get(taskId);
      if (start === undefined) return [];

      const seen = new Set<string>([start.id]);
      let head = start;
      while (head.resumedFrom !== null && !seen.has(head.resumedFrom)) {
        const parent = this.get(head.resumedFrom);
        // 前驱被删了（会话级联删除）就停在能到达的那一层，别假装链还在
        if (parent === undefined) break;
        seen.add(parent.id);
        head = parent;
      }

      // 往下走用自己的一份已访问集合：上面那趟记的是祖先，拿它去跳过后继，
      // 会把"从链中间开始查"变成只返回链首一条（踩过）。
      const visited = new Set<string>();
      const chain: TaskRunRow[] = [];
      const pending: TaskRunRow[] = [head];
      for (let i = 0; i < pending.length; i += 1) {
        const current = pending[i];
        if (current === undefined) continue;
        visited.add(current.id);
        chain.push(current);
        // 走 0016 的部分索引：绝大多数任务这一列是 NULL，不必扫全表
        const children = allRows<RawTaskRun>(
          db,
          "SELECT * FROM task_runs WHERE resumed_from = ? ORDER BY created_at",
          current.id,
        ).map(toRow);
        for (const child of children) {
          if (visited.has(child.id)) continue;
          visited.add(child.id);
          pending.push(child);
        }
      }
      return chain.toSorted((a, b) => a.createdAt - b.createdAt);
    },
  };
}
