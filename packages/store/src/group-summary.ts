import { getRow, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 群聊摘要（M3「可靠」之后的一块读得懂的元信息）。
 *
 * 一个会话只留**最新一份**：重复生成是覆盖，不是追加。历史摘要没有产品价值，
 * 拿两版做 diff 只会让这里多一张表、多一个接口，用户并不会多看到什么。
 *
 * 要点存 JSON 文本而不是单开一张表：一列里就是几条短句，拆表换来的是每次读都
 * 要 JOIN，而这两列永远是整份一起读、整份一起写。
 */
export interface GroupSummaryRow {
  id: string;
  sessionId: string;
  createdAt: number;
  /** 生成这一份用的模型名 */
  model: string;
  /** 这份摘要覆盖到会话里的哪条消息（messages.seq） */
  coveredSeq: number;
  /** 要点；降级生成的摘要是空数组 */
  points: string[];
  /** 一句话总述（降级时是模型的整段原话） */
  text: string;
}

export interface GroupSummaryInput {
  sessionId: string;
  model: string;
  coveredSeq: number;
  points: readonly string[];
  text: string;
}

interface RawGroupSummary {
  id: string;
  session_id: string;
  created_at: number;
  model: string;
  covered_seq: number;
  points: string;
  text: string;
}

/**
 * 读要点。
 *
 * 坏了就退回空数组而不是抛：这一列是我们自己写的 JSON，但导入的旧数据、
 * 手改过的库都可能让它变成一坨坏字。一个坏字段不该让整个摘要面板变成错误态——
 * 用户至少还能读到那句话。
 */
function parsePoints(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.trim())
      .filter((p) => p !== "");
  } catch {
    return [];
  }
}

const toRow = (r: RawGroupSummary): GroupSummaryRow => ({
  id: r.id,
  sessionId: r.session_id,
  createdAt: r.created_at,
  model: r.model,
  coveredSeq: r.covered_seq,
  points: parsePoints(r.points),
  text: r.text,
});

export function createGroupSummariesRepo(db: Db) {
  return {
    /**
     * 写入/替换这个会话的摘要。
     *
     * ON CONFLICT(session_id) 的 upsert 而不是"先删再插"或"先查再决定"：
     * 后者在"查询与写入之间"总会留下一个窗口（多窗口同时点更新就会撞），
     * 而这里靠 UNIQUE 约束让冲突自己收敛成一行——幂等由库保证，不靠调用方自觉。
     */
    save(input: GroupSummaryInput): GroupSummaryRow {
      db.prepare(
        `INSERT INTO group_summaries (id, session_id, created_at, model, covered_seq, points, text)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           created_at = excluded.created_at,
           model = excluded.model,
           covered_seq = excluded.covered_seq,
           points = excluded.points,
           text = excluded.text`,
      ).run(
        newId(),
        input.sessionId,
        Date.now(),
        input.model,
        input.coveredSeq,
        JSON.stringify(input.points),
        input.text,
      );
      // 读回刚写的那一行：id / createdAt 只有库知道，拼一份猜的返回值迟早和库里不一样
      return this.get(input.sessionId) as GroupSummaryRow;
    },

    /** 这个会话的摘要；没有就是 null（"还没总结过"是一个合法状态，不是错误） */
    get(sessionId: string): GroupSummaryRow | null {
      const raw = getRow<RawGroupSummary>(
        db,
        "SELECT * FROM group_summaries WHERE session_id = ?",
        sessionId,
      );
      return raw ? toRow(raw) : null;
    },

    /**
     * coveredSeq 之后还有多少条消息——界面上那句"之后还有 N 条新的"。
     *
     * 读的是 messages 表：摘要的"新鲜度"只有和消息表比才有意义，
     * 而这一列本来就属于摘要，不该让宿主自己拼一条跨表的 SQL。
     */
    messagesAfter(sessionId: string, coveredSeq: number): number {
      const row = getRow<{ n: number }>(
        db,
        "SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND seq > ?",
        sessionId,
        coveredSeq,
      );
      return row?.n ?? 0;
    },
  };
}
