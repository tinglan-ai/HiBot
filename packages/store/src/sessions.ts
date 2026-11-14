import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export interface SessionRow {
  id: string;
  agentId: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  /** 软删时间；null = 还活着。删了也照样返回，调用方要能区分"删了"和"没有" */
  deletedAt: number | null;
}

interface RawSession {
  id: string;
  agent_id: string;
  title: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const toSession = (r: RawSession): SessionRow => ({
  id: r.id,
  agentId: r.agent_id,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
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
        deletedAt: null,
      };
      db.prepare(
        "INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(row.id, row.agentId, row.title, row.createdAt, row.updatedAt);
      return row;
    },

    /**
     * 已归档的会话也返回：get 是"按 id 查这条记录"，不是"列表里点得开"。
     * 路由层要靠 deletedAt 把它当 404，而不是让"删了"和"不存在"混成一种回答。
     */
    get(id: string): SessionRow | null {
      const raw = getRow<RawSession>(db, "SELECT * FROM sessions WHERE id = ?", id);
      return raw ? toSession(raw) : null;
    },

    /** 只列活会话：已归档的在对话列表里不该占位，用户是要"删掉它" */
    list(agentId?: string): SessionRow[] {
      // rowid 兜底：同一毫秒创建的两个会话，updated_at 相同，
      // 只按时间排序结果是不确定的（SQLite 不保证稳定序）。加 rowid DESC 才可复现。
      const sql = agentId
        ? "SELECT * FROM sessions WHERE agent_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC"
        : "SELECT * FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC";
      const rows = agentId ? allRows<RawSession>(db, sql, agentId) : allRows<RawSession>(db, sql);
      return rows.map(toSession);
    },

    /**
     * 软删。只处理活会话：不存在或已删都返回 false，路由层据此回 404——
     * 重复点一次"删除"不该被当成又发生了一件事。
     *
     * 不动 updated_at：归档不是"刚聊过"，而列表也已经在 SQL 里把它排除了。
     */
    archive(id: string): boolean {
      const result = db
        .prepare("UPDATE sessions SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
        .run(Date.now(), id);
      // changes 是 BigInt 还是 number 取决于驱动，两种都收
      return Number(result.changes) > 0;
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
