import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export interface SessionRow {
  id: string;
  agentId: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RawSession {
  id: string;
  agent_id: string;
  title: string | null;
  created_at: number;
  updated_at: number;
}

const toSession = (r: RawSession): SessionRow => ({
  id: r.id,
  agentId: r.agent_id,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function createSessionsRepo(db: Db) {
  return {
    create(input: { agentId: string; title?: string | null }): SessionRow {
      const now = Date.now();
      const row: SessionRow = {
        id: newId(),
        agentId: input.agentId,
        title: input.title ?? null,
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(
        "INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(row.id, row.agentId, row.title, row.createdAt, row.updatedAt);
      return row;
    },

    get(id: string): SessionRow | null {
      const raw = getRow<RawSession>(db, "SELECT * FROM sessions WHERE id = ?", id);
      return raw ? toSession(raw) : null;
    },

    list(agentId?: string): SessionRow[] {
      // rowid 兜底：同一毫秒创建的两个会话，updated_at 相同，
      // 只按时间排序结果是不确定的（SQLite 不保证稳定序）。加 rowid DESC 才可复现。
      const sql = agentId
        ? "SELECT * FROM sessions WHERE agent_id = ? ORDER BY updated_at DESC, rowid DESC"
        : "SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC";
      const rows = agentId ? allRows<RawSession>(db, sql, agentId) : allRows<RawSession>(db, sql);
      return rows.map(toSession);
    },

    touch(id: string): void {
      runStatement(db, "UPDATE sessions SET updated_at = ? WHERE id = ?", Date.now(), id);
    },

    /**
     * 改标题。只写 title，**不动 updated_at**。
     *
     * 列表按 updated_at 排序，而"改了名字"不是"这个会话刚被聊过"。
     * 连带 touch 的话，把三个月前的旧对话改个名就会把它顶到最前面，
     * 用户想找的是"最近聊过的"，不是"最近改过名的"。
     */
    rename(id: string, title: string): void {
      runStatement(db, "UPDATE sessions SET title = ? WHERE id = ?", title, id);
    },
  };
}
