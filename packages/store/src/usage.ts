import { allRows, getRow, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 按回合的 token 用量台账（M3「可靠」第一块）。
 *
 * 只有网关真的回过 usage 才落行：拿不到就一行都不写。"记一个 0"比不记更坏——
 * 用量页会显示"这周花了 0"，用户以为统计坏了，实际是我们没有数据。
 *
 * 金额不落库：单价随时会变，把今天折出来的钱冻在库里，明天改价就对不上了。
 * 折算发生在读出时（packages/host/src/usage.ts）。
 */
export interface UsageEventInput {
  sessionId: string;
  /** 这一轮说话的是哪只 Bot；没有作者的历史数据传 null */
  agentId: string | null;
  /** 回这一次 usage 的网关。注入替身（测试 / E2E）也有 id，不猜用户配置 */
  providerId: string | null;
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** 只在这一轮刚好起了一个后台任务时才有 */
  taskId?: string | null;
}

export interface UsageEventRow {
  id: string;
  createdAt: number;
  sessionId: string;
  agentId: string | null;
  providerId: string | null;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  taskId: string | null;
}

interface RawUsageEvent {
  id: string;
  created_at: number;
  session_id: string;
  agent_id: string | null;
  provider_id: string | null;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  task_id: string | null;
}

const toRow = (r: RawUsageEvent): UsageEventRow => ({
  id: r.id,
  createdAt: r.created_at,
  sessionId: r.session_id,
  agentId: r.agent_id ?? null,
  providerId: r.provider_id ?? null,
  model: r.model,
  promptTokens: r.prompt_tokens,
  completionTokens: r.completion_tokens,
  totalTokens: r.total_tokens,
  taskId: r.task_id ?? null,
});

/**
 * 负数和 NaN 一律按 0。
 *
 * node:sqlite 的绑定遇到 NaN 会直接抛，而这个写入发生在回合收尾处；那里已经包了
 * try/catch，抛出去只会变成一条 warn 然后丢掉整条用量。夹在入口这里，
 * 一条坏值最多让那条数字难看，不会让整轮的花费凭空消失。
 */
function tokenCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

export function createUsageRepo(db: Db) {
  return {
    record(input: UsageEventInput): UsageEventRow {
      const id = newId();
      const createdAt = Date.now();
      const prompt = tokenCount(input.promptTokens);
      const completion = tokenCount(input.completionTokens);
      db.prepare(
        `INSERT INTO usage_events (id, created_at, session_id, agent_id, provider_id, model,
                                  prompt_tokens, completion_tokens, total_tokens, task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        createdAt,
        input.sessionId,
        input.agentId,
        input.providerId,
        input.model,
        prompt,
        completion,
        prompt + completion,
        input.taskId ?? null,
      );
      return this.get(id) as UsageEventRow;
    },

    get(id: string): UsageEventRow | undefined {
      const raw = getRow<RawUsageEvent>(db, "SELECT * FROM usage_events WHERE id = ?", id);
      return raw ? toRow(raw) : undefined;
    },

    /**
     * 时间窗内的全部用量，按时间升序（分组由 host 侧的纯函数做）。
     *
     * 不做分页/截断：一行只有几十字节，一年的对话也就几千行；设一个上限
     * 反而会让"全部"口径悄悄少算一部分花费，而少算的钱是看不出来的。
     */
    list(range: { from?: number | undefined; to?: number | undefined } = {}): UsageEventRow[] {
      const where: string[] = [];
      const params: number[] = [];
      if (range.from !== undefined) {
        where.push("created_at >= ?");
        params.push(range.from);
      }
      if (range.to !== undefined) {
        where.push("created_at <= ?");
        params.push(range.to);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      return allRows<RawUsageEvent>(
        db,
        `SELECT * FROM usage_events ${clause} ORDER BY created_at ASC, rowid ASC`,
        ...params,
      ).map(toRow);
    },

    /** 某个后台任务名下的用量（任务详情里的"本任务花了多少"）。 */
    listByTask(taskId: string): UsageEventRow[] {
      return allRows<RawUsageEvent>(
        db,
        "SELECT * FROM usage_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC",
        taskId,
      ).map(toRow);
    },
  };
}
