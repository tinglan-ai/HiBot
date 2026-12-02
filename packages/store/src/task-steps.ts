import { DAY_MS, DEFAULT_ARTIFACT_RETENTION_DAYS } from "./artifact-prune.js";
import { allRows, getRow, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 任务的步骤与产物（HIB-068 后半截）。
 *
 * 一条真实的长活是"拉依赖 → 构建 → 跑测试 → 写报告"，而在任务中心里它曾经只是
 * 四条互不相干的记录：用户看不出它们属于同一件事，也说不出这条任务产出了哪些文件。
 *
 * 判据只取**已经发生过的事实**，不做语义猜测：
 * - 一步 = 这一轮里的一次工具调用（工具名、人话标签、ok/error/denied、耗时）；
 * - 产物 = 这一轮里 write_file / edit_file **成功**写下的路径。
 *   run_command 不认产物：它碰了哪些文件我们根本不知道，编一个"产物"就是在骗人。
 */

/** 一步的结局。和工具卡片的三种终态一一对应，不另起一套状态。 */
export type TaskStepStatus = "ok" | "error" | "denied";

export interface TaskStepInput {
  taskId: string;
  /** 这一轮落账的 assistant 消息；续跑/历史数据可能没有 */
  messageId: string | null;
  toolName: string;
  /** 一句人话（「写文件 · notes/todo.md」）。界面直接显示，不在渲染层再拼一次 */
  label: string;
  status: TaskStepStatus;
  startedAt: number;
  finishedAt: number;
  /** 工具卡上那句结果摘要，界面上鼠标悬停才看 */
  note: string | null;
  /**
   * 这一步属于哪一轮（B0）。任务详情靠它反查"这条任务改过哪些文件"——
   * 文件快照按 run 存，没有这一列就不知道要撤销哪个 run。
   * 0028 之前的历史步骤没有它，读回 null。
   */
  runId?: string | null;
}

export interface TaskStepRow extends TaskStepInput {
  id: string;
  /** 同一任务内从 1 递增 */
  seq: number;
}

export interface TaskArtifactInput {
  taskId: string;
  /** 绝对路径：界面要能直接复制到终端里用 */
  path: string;
  bytes: number;
  messageId: string | null;
  createdAt?: number;
}

export interface TaskArtifactRow {
  id: string;
  taskId: string;
  path: string;
  bytes: number;
  createdAt: number;
  messageId: string | null;
  expiresAt: number | null;
  retained: boolean;
  deletedAt: number | null;
}

interface RawTaskStep {
  id: string;
  task_id: string;
  seq: number;
  message_id: string | null;
  tool_name: string;
  label: string;
  status: TaskStepStatus;
  started_at: number;
  finished_at: number;
  note: string | null;
  run_id: string | null;
}

interface RawTaskArtifact {
  id: string;
  task_id: string;
  path: string;
  bytes: number;
  created_at: number;
  message_id: string | null;
  expires_at: number | null;
  retained: number;
  deleted_at: number | null;
}

const toStepRow = (r: RawTaskStep): TaskStepRow => ({
  id: r.id,
  taskId: r.task_id,
  seq: r.seq,
  messageId: r.message_id ?? null,
  toolName: r.tool_name,
  label: r.label,
  status: r.status,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  note: r.note ?? null,
  runId: r.run_id ?? null,
});

const toArtifactRow = (r: RawTaskArtifact): TaskArtifactRow => ({
  id: r.id,
  taskId: r.task_id,
  path: r.path,
  bytes: r.bytes,
  createdAt: r.created_at,
  messageId: r.message_id ?? null,
  expiresAt: r.expires_at,
  retained: r.retained === 1,
  deletedAt: r.deleted_at,
});

// Share the eligibility check so a candidate retained after the scan is protected at write time.
const expiredArtifact = `retained = 0 AND deleted_at IS NULL
  AND COALESCE(expires_at, created_at + ?) <= ?
  AND EXISTS (SELECT 1 FROM task_runs
    WHERE id = task_artifacts.task_id AND status IN ('done', 'failed', 'killed'))`;

export function createTaskStepsRepo(db: Db) {
  return {
    /**
     * 记一步。
     *
     * seq 由这里算（MAX+1）而不是让调用方传：调用方只关心"又发生了一件事"，
     * 让每处都自己数一遍迟早会数重或数漏。算序号与插入必须在同一个事务里，
     * 否则两次并发插入会读到同一个 MAX —— 那正是 UNIQUE(task_id, seq) 想要撞出来的错误，
     * 但撞出来之前没必要先自己制造它。
     */
    addStep(input: TaskStepInput): TaskStepRow {
      const id = newId();
      db.exec("BEGIN");
      let seq: number;
      try {
        const row = getRow<{ last: number | null }>(
          db,
          "SELECT MAX(seq) AS last FROM task_steps WHERE task_id = ?",
          input.taskId,
        );
        seq = (row?.last ?? 0) + 1;
        db.prepare(
          `INSERT INTO task_steps (id, task_id, seq, message_id, tool_name, label, status,
                                    started_at, finished_at, note, run_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.taskId,
          seq,
          input.messageId,
          input.toolName,
          input.label,
          input.status,
          input.startedAt,
          input.finishedAt,
          input.note,
          input.runId ?? null,
        );
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return {
        id,
        seq,
        taskId: input.taskId,
        messageId: input.messageId,
        toolName: input.toolName,
        label: input.label,
        status: input.status,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
        note: input.note,
        runId: input.runId ?? null,
      };
    },

    /**
     * 记一个产物。
     *
     * 同一个文件被写两次只更新 bytes，不新增一行：产物回答的是"这条任务产出了哪些文件"，
     * 不是"写过几次文件"——后者在步骤里已经有两条记录了。
     */
    addArtifact(input: TaskArtifactInput): void {
      const createdAt = input.createdAt ?? Date.now();
      db.prepare(
        `INSERT INTO task_artifacts (id, task_id, path, bytes, created_at, message_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id, path) DO UPDATE SET bytes = excluded.bytes`,
      ).run(
        newId(),
        input.taskId,
        input.path,
        input.bytes,
        createdAt,
        input.messageId,
        createdAt + DEFAULT_ARTIFACT_RETENTION_DAYS * DAY_MS,
      );
    },

    listExpiredArtifacts(now: number, retentionDays = DEFAULT_ARTIFACT_RETENTION_DAYS): TaskArtifactRow[] {
      return allRows<RawTaskArtifact>(
        db,
        `SELECT * FROM task_artifacts WHERE ${expiredArtifact} ORDER BY created_at, id`,
        retentionDays * DAY_MS,
        now,
      ).map(toArtifactRow);
    },

    markArtifactDeleted(id: string, now: number, retentionDays = DEFAULT_ARTIFACT_RETENTION_DAYS): boolean {
      const { changes } = db.prepare(
        `UPDATE task_artifacts SET deleted_at = ? WHERE id = ? AND ${expiredArtifact}`,
      ).run(now, id, retentionDays * DAY_MS, now);
      return Number(changes) > 0;
    },

    retainArtifact(taskId: string, id: string): boolean {
      const { changes } = db.prepare(
        "UPDATE task_artifacts SET retained = 1 WHERE task_id = ? AND id = ? AND deleted_at IS NULL",
      ).run(taskId, id);
      return Number(changes) > 0;
    },

    /**
     * 一条任务的全部步骤与产物，一次取回：界面同时要这两块，分两次请求只是多一次往返。
     * 步骤按 seq（= 发生顺序），产物按写入顺序。
     *
     * 名字带 Steps 不是啰嗦：任务台账里已经有一个 list()（按状态列任务），
     * 两者展开到同一个仓储上，重名会让任务列表被悄悄覆盖成步骤（踩过）。
     */
    listSteps(taskId: string): { steps: TaskStepRow[]; artifacts: TaskArtifactRow[] } {
      return {
        steps: allRows<RawTaskStep>(
          db,
          "SELECT * FROM task_steps WHERE task_id = ? ORDER BY seq",
          taskId,
        ).map(toStepRow),
        artifacts: allRows<RawTaskArtifact>(
          db,
          "SELECT * FROM task_artifacts WHERE task_id = ? ORDER BY created_at, id",
          taskId,
        ).map(toArtifactRow),
      };
    },
  };
}
