import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export type Role = "user" | "assistant" | "system";
export type PartKind = "text" | "reasoning" | "tool_call" | "attachment";

export interface MessageRow {
  id: string;
  sessionId: string;
  role: Role;
  seq: number;
  clientMessageId: string | null;
  createdAt: number;
}

export interface PartRow {
  id: string;
  messageId: string;
  kind: PartKind;
  ordinal: number;
  content: string;
  createdAt: number;
}

interface RawMessage {
  id: string;
  session_id: string;
  role: Role;
  seq: number;
  client_message_id: string | null;
  created_at: number;
}
interface RawPart {
  id: string;
  message_id: string;
  kind: PartKind;
  ordinal: number;
  content: string;
  created_at: number;
}

const toMessage = (r: RawMessage): MessageRow => ({
  id: r.id,
  sessionId: r.session_id,
  role: r.role,
  seq: r.seq,
  clientMessageId: r.client_message_id,
  createdAt: r.created_at,
});

export function createMessagesRepo(db: Db) {
  function nextSeq(sessionId: string): number {
    const row = db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE session_id = ?")
      .get(sessionId) as { next: number };
    return row.next;
  }

  return {
    /** 追加一条消息；同一 clientMessageId 重复调用返回既有消息（幂等）。 */
    append(input: {
      sessionId: string;
      role: Role;
      clientMessageId?: string | null;
    }): { message: MessageRow; created: boolean } {
      if (input.clientMessageId) {
        const existing = getRow<RawMessage>(
          db,
          "SELECT * FROM messages WHERE session_id = ? AND client_message_id = ?",
          input.sessionId,
          input.clientMessageId,
        );
        if (existing) return { message: toMessage(existing), created: false };
      }

      const now = Date.now();
      const message: MessageRow = {
        id: newId(),
        sessionId: input.sessionId,
        role: input.role,
        seq: nextSeq(input.sessionId),
        clientMessageId: input.clientMessageId ?? null,
        createdAt: now,
      };

      db.exec("BEGIN");
      try {
        db.prepare(
          "INSERT INTO messages (id, session_id, role, seq, client_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          message.id,
          message.sessionId,
          message.role,
          message.seq,
          message.clientMessageId,
          message.createdAt,
        );
        db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }

      return { message, created: true };
    },

    /** 追加片段并返回片段 id；流式场景由调用方逐个 delta 追加。 */
    appendPart(input: {
      messageId: string;
      kind: PartKind;
      content?: string;
    }): PartRow {
      const row = getRow<{ next: number }>(
        db,
        "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM message_parts WHERE message_id = ?",
        input.messageId,
      );
      const part: PartRow = {
        id: newId(),
        messageId: input.messageId,
        kind: input.kind,
        ordinal: row?.next ?? 1,
        content: input.content ?? "",
        createdAt: Date.now(),
      };
      db.prepare(
        "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(part.id, part.messageId, part.kind, part.ordinal, part.content, part.createdAt);
      return part;
    },

    /** 流式增量：把 delta 追加到已有片段。 */
    appendToPart(partId: string, delta: string): void {
      runStatement(db, "UPDATE message_parts SET content = content || ? WHERE id = ?", delta, partId);
    },

    /** 覆盖片段内容。工具卡从"运行中"变成"已完成"用它。 */
    setPartContent(partId: string, content: string): void {
      runStatement(db, "UPDATE message_parts SET content = ? WHERE id = ?", content, partId);
    },

    listBySession(sessionId: string, limit = 100): Array<MessageRow & { parts: PartRow[] }> {
      const messages = allRows<RawMessage>(
        db,
        `SELECT * FROM (
           SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
        sessionId,
        limit,
      );

      if (messages.length === 0) return [];

      const ids = messages.map((m) => m.id);
      const placeholders = ids.map(() => "?").join(",");
      const parts = allRows<RawPart>(
        db,
        `SELECT * FROM message_parts WHERE message_id IN (${placeholders}) ORDER BY ordinal ASC`,
        ...ids,
      );

      const byMessage = new Map<string, PartRow[]>();
      for (const p of parts) {
        const list = byMessage.get(p.message_id) ?? [];
        list.push({
          id: p.id,
          messageId: p.message_id,
          kind: p.kind,
          ordinal: p.ordinal,
          content: p.content,
          createdAt: p.created_at,
        });
        byMessage.set(p.message_id, list);
      }

      return messages.map((m) => ({ ...toMessage(m), parts: byMessage.get(m.id) ?? [] }));
    },
  };
}
