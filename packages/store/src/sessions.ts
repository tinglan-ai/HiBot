import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export interface SessionRow {
  id: string;
  agentId: string;
  title: string | null;
  /**
   * 群里"没点名时谁来回答"。
   *
   * all = 全员依次回（默认，与升级前行为一致）；primary = 只有主 Bot 回。
   * @ 点名永远优先，与本策略无关。
   */
  replyPolicy: "all" | "primary";
  createdAt: number;
  updatedAt: number;
  /** 软删时间；null = 还活着。删了也照样返回，调用方要能区分"删了"和"没有" */
  deletedAt: number | null;
}

interface RawSession {
  id: string;
  agent_id: string;
  title: string | null;
  reply_policy: "all" | "primary" | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const toSession = (r: RawSession): SessionRow => ({
  id: r.id,
  agentId: r.agent_id,
  title: r.title,
  // 迁移前的老行（以及导入来的旧数据）没有这一列的值：按产品默认当 all
  replyPolicy: r.reply_policy ?? "all",
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});

export function createSessionsRepo(db: Db) {
  return {
    /**
     * 建会话。
     *
     * participantIds 是群聊的参与者；主 Bot（agentId）一定在里面。
     * 会话行与参与者行必须一起成功：只落了会话、参与者一条没写，界面会显示
     * "一个没有人的群"，而且消息发出去谁都不回。
     */
    create(input: { agentId: string; title?: string | null; participantIds?: string[] }): SessionRow {
      const now = Date.now();
      const row: SessionRow = {
        id: newId(),
        agentId: input.agentId,
        title: input.title ?? null,
        // 新会话一律从默认策略开始；INSERT 不带这一列，由库默认值兜底
        replyPolicy: "all",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      // 去重后主 Bot 排第一：调用方可能把主 Bot 也写进 participantIds 里
      const participantIds = [...new Set([input.agentId, ...(input.participantIds ?? [])])];

      db.exec("BEGIN");
      try {
        db.prepare(
          "INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ).run(row.id, row.agentId, row.title, row.createdAt, row.updatedAt);
        const insertParticipant = db.prepare(
          "INSERT INTO session_participants (session_id, agent_id, joined_at) VALUES (?, ?, ?)",
        );
        for (const id of participantIds) insertParticipant.run(row.id, id, now);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return row;
    },

    /**
     * 会话的参与者，主 Bot 排第一。
     *
     * 群聊里"谁先说"要是随机的，用户每次看到的顺序都不一样。
     * 主 Bot（建会话的那只）先开口，其余按入群顺序。
     */
    participants(sessionId: string): string[] {
      return allRows<{ agent_id: string }>(
        db,
        `SELECT p.agent_id FROM session_participants p
           JOIN sessions s ON s.id = p.session_id
          WHERE p.session_id = ?
          ORDER BY (p.agent_id = s.agent_id) DESC, p.joined_at ASC, p.agent_id ASC`,
        sessionId,
      ).map((r) => r.agent_id);
    },

    /**
     * 加人。已经在群里返回 false——重复点一次「加入」不该多插一行，也不该报错。
     *
     * 不先查再写：查完到插入之间有个窗口，连点两下会撞主键。靠主键
     * (session_id, agent_id) 去重，再用 changes 判断到底插没插进去。
     * 会话不存在时让外键自己抛——那是路由层的 404，不该被当成"加成功了"。
     */
    addParticipant(sessionId: string, agentId: string): boolean {
      const result = db
        .prepare("INSERT OR IGNORE INTO session_participants (session_id, agent_id, joined_at) VALUES (?, ?, ?)")
        .run(sessionId, agentId, Date.now());
      // changes 是 BigInt 还是 number 取决于驱动，两种都收
      return Number(result.changes) > 0;
    },

    /**
     * 退群。主 Bot 退不了，不在群里也返回 false。
     *
     * 主 Bot（sessions.agent_id）是会话的归属者：它走了这个群就没人兜底，
     * 参与者列表也会出现"主 Bot 不在里面"的怪状态。判定跟着 DELETE 一条 SQL 走完，
     * 不先查再删——查完到删之间它可能已经被别的地方加回来或删掉了。
     */
    removeParticipant(sessionId: string, agentId: string): boolean {
      const result = db
        .prepare(
          `DELETE FROM session_participants
            WHERE session_id = ?
              AND agent_id = ?
              AND agent_id <> (SELECT sessions.agent_id FROM sessions WHERE sessions.id = ?)`,
        )
        .run(sessionId, agentId, sessionId);
      return Number(result.changes) > 0;
    },

    /**
     * 已归档的会话也返回：get 是"按 id 查这条记录"，不是"列表里点得开"。
     * 路由层要靠 deletedAt 把它当 404，而不是让"删了"和"不存在"混成一种回答。
     */
    get(id: string): SessionRow | null {
      const raw = getRow<RawSession>(db, "SELECT * FROM sessions WHERE id = ?", id);
      return raw ? toSession(raw) : null;
    },

    /**
     * 只列活会话：已归档的在对话列表里不该占位，用户是要"删掉它"。
     *
     * 按 Bot 过滤时，"我是主 Bot"和"我是参与者"都算——群聊里每个参与者都要
     * 能在自己的对话列表里找到它，否则 B 在群里说过话，回到 B 却找不到那个群。
     */
    list(agentId?: string): SessionRow[] {
      // rowid 兜底：同一毫秒创建的两个会话，updated_at 相同，
      // 只按时间排序结果是不确定的（SQLite 不保证稳定序）。加 rowid DESC 才可复现。
      if (agentId === undefined) {
        return allRows<RawSession>(
          db,
          "SELECT * FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC",
        ).map(toSession);
      }
      return allRows<RawSession>(
        db,
        `SELECT s.* FROM sessions s
          WHERE s.deleted_at IS NULL
            AND (
              s.agent_id = ?
              OR EXISTS (
                SELECT 1 FROM session_participants p
                 WHERE p.session_id = s.id AND p.agent_id = ?
              )
            )
          ORDER BY s.updated_at DESC, s.rowid DESC`,
        agentId,
        agentId,
      ).map(toSession);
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

    /**
     * 改群聊的「未点名时谁回」。只写 reply_policy 一列，**不动 updated_at**。
     *
     * 与 rename 同一个道理：改设置不是"刚聊过"。顺手 touch 会把一个上周的群
     * 顶到对话列表最前面，用户找的是最近聊过的，不是最近调过设置的。
     */
    setReplyPolicy(id: string, policy: "all" | "primary"): void {
      runStatement(db, "UPDATE sessions SET reply_policy = ? WHERE id = ?", policy, id);
    },

    /**
     * 只在会话还没名字时起名，返回是否真的写进去了。
     *
     * 用一条条件 UPDATE 而不是先读后写：手动改名和首条消息的自动标题可能并发到达，
     * 读到空标题后写回时它可能已经被用户改过，先读后写会把刚起的名覆盖掉。
     * 判定条件与 host 的"未命名"口径一致（NULL / 空白 / 「新对话」）。
     * 同样不碰 updated_at：起名不是一次对话活跃。
     */
    renameIfUntitled(id: string, title: string): boolean {
      const result = db
        .prepare(
          "UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR TRIM(title) = '' OR title = '新对话')",
        )
        .run(title, id);
      // changes 是 BigInt 还是 number 取决于驱动，两种都收
      return Number(result.changes) > 0;
    },
  };
}
