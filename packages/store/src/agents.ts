import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export type AgentTier = "readonly" | "workspace" | "full";

export interface AgentRow {
  id: string;
  name: string;
  emoji: string;
  /** 头像引用；null = 用 emoji。值由协议层校验，仓储只负责存取 */
  avatar: string | null;
  persona: string;
  /** 覆盖全局模型名；null = 用设置里那个 */
  model: string | null;
  /** 用哪个网关；null = 默认网关 */
  providerId: string | null;
  tier: AgentTier;
  createdAt: number;
  updatedAt: number;
}

interface RawAgent {
  id: string;
  name: string;
  emoji: string;
  avatar: string | null;
  persona: string;
  model: string | null;
  provider_id: string | null;
  tier: AgentTier;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const toRow = (r: RawAgent): AgentRow => ({
  id: r.id,
  name: r.name,
  emoji: r.emoji,
  avatar: r.avatar,
  persona: r.persona,
  model: r.model,
  providerId: r.provider_id,
  tier: r.tier,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** 归档查询的 WHERE 已经保证 deleted_at 非空，收窄成 number 后调用方不用再判空 */
interface RawArchivedAgent extends RawAgent {
  deleted_at: number;
}

const toArchivedRow = (r: RawArchivedAgent) => ({
  ...toRow(r),
  archivedAt: r.deleted_at,
});

export function createAgentsRepo(db: Db) {
  return {
    create(input: {
      name: string;
      emoji?: string;
      avatar?: string | null;
      persona?: string;
      model?: string | null;
      providerId?: string | null;
      tier?: AgentTier;
    }): AgentRow {
      const now = Date.now();
      const row: AgentRow = {
        id: newId(),
        name: input.name,
        emoji: input.emoji ?? "🤖",
        avatar: input.avatar ?? null,
        persona: input.persona ?? "",
        model: input.model ?? null,
        providerId: input.providerId ?? null,
        tier: input.tier ?? "workspace",
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(
        `INSERT INTO agents (id, name, emoji, avatar, persona, model, provider_id, tier, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.name,
        row.emoji,
        row.avatar,
        row.persona,
        row.model,
        row.providerId,
        row.tier,
        row.createdAt,
        row.updatedAt,
      );
      return row;
    },

    get(id: string): AgentRow | null {
      const raw = getRow<RawAgent>(db, "SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL", id);
      return raw ? toRow(raw) : null;
    },

    /**
     * 包含已归档的 Bot。
     *
     * 只给"历史里这是谁干的"用：Bot 归档了，它当初想删你文件这件事仍然发生过，
     * 审批历史里写"是 HiBot 干的"比写"未知"诚实得多。
     */
    getAny(id: string): AgentRow | null {
      const raw = getRow<RawAgent>(db, "SELECT * FROM agents WHERE id = ?", id);
      return raw ? toRow(raw) : null;
    },

    /** 按创建时间正序：Bot 列表的顺序要稳定，用户的心智里"第一个是我建的助理" */
    list(): AgentRow[] {
      return allRows<RawAgent>(
        db,
        "SELECT * FROM agents WHERE deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
      ).map(toRow);
    },

    /** 回收站列表。deleted_at 一并返回：界面要写"什么时候归档的"，updatedAt 表达不了这个语义 */
    listArchived(): Array<AgentRow & { archivedAt: number }> {
      // rowid DESC 兜底：同一毫秒归档的两个 Bot 只按 deleted_at 排序不可复现（SQLite 不保证稳定序）
      return allRows<RawArchivedAgent>(
        db,
        "SELECT * FROM agents WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC",
      ).map(toArchivedRow);
    },

    /**
     * 局部更新。
     *
     * 字段类型显式写成 `T | undefined`（而不是 `T?`）：调用方是 zod 校验后的数据，
     * 它的可选字段就是 `T | undefined`，在 exactOptionalPropertyTypes 下两者不兼容。
     */
    update(
      id: string,
      patch: {
        name?: string | undefined;
        emoji?: string | undefined;
        avatar?: string | null | undefined;
        persona?: string | undefined;
        model?: string | null | undefined;
        providerId?: string | null | undefined;
        tier?: AgentTier | undefined;
      },
    ): AgentRow | null {
      const current = this.get(id);
      if (!current) return null;
      runStatement(
        db,
        `UPDATE agents SET name = ?, emoji = ?, avatar = ?, persona = ?, model = ?, provider_id = ?, tier = ?, updated_at = ? WHERE id = ?`,
        patch.name ?? current.name,
        patch.emoji ?? current.emoji,
        patch.avatar === undefined ? current.avatar : patch.avatar,
        patch.persona ?? current.persona,
        patch.model === undefined ? current.model : patch.model,
        patch.providerId === undefined ? current.providerId : patch.providerId,
        patch.tier ?? current.tier,
        Date.now(),
        id,
      );
      return this.get(id);
    },

    /** 软删。会话与消息留着——用户删一个 Bot 不该顺手抹掉聊天记录。 */
    archive(id: string): boolean {
      const current = this.get(id);
      if (!current) return false;
      runStatement(db, "UPDATE agents SET deleted_at = ?, updated_at = ? WHERE id = ?", Date.now(), Date.now(), id);
      return true;
    },

    /**
     * 取消归档。只认已归档的 id：在用的 Bot 调这个返回 null，不当成"恢复成功"——
     * 重复点一次不该让用户以为又发生了一件事。
     *
     * 名字被在用的 Bot 占着时，唯一索引 ux_agents_name 会抛 SQLITE_CONSTRAINT。
     * 这里故意不 catch：让 host 转成 409，用户看到"这名字已经被占了"；
     * 吞掉就成了静默失败，界面上会显示恢复成功但列表里没有。
     */
    restore(id: string): AgentRow | null {
      const archived = getRow<RawAgent>(db, "SELECT * FROM agents WHERE id = ? AND deleted_at IS NOT NULL", id);
      if (!archived) return null;
      runStatement(db, "UPDATE agents SET deleted_at = NULL, updated_at = ? WHERE id = ?", Date.now(), id);
      return this.get(id);
    },

    /**
     * 保证默认 Bot 存在。
     *
     * 迁移已经种过一行，但用户可能把它软删了。这时**恢复**它而不是重新插一行——
     * 同 id 再插会撞主键，应用直接起不来。
     */
    ensureDefault(): AgentRow {
      const existing = this.get("default");
      if (existing) return existing;

      runStatement(
        db,
        "UPDATE agents SET deleted_at = NULL, updated_at = ? WHERE id = 'default'",
        Date.now(),
      );
      const restored = this.get("default");
      if (restored) return restored;

      const now = Date.now();
      db.prepare(
        `INSERT INTO agents (id, name, emoji, avatar, persona, model, tier, created_at, updated_at)
         VALUES ('default', 'HiBot', '🤖', 'preset:geom-circle', '', NULL, 'workspace', ?, ?)`,
      ).run(now, now);

      const created = this.get("default");
      // 刚插进去还读不到，只可能是数据库坏了——抛比返回 null 好，至少日志里看得见
      if (!created) throw new Error("默认 Bot 创建失败");
      return created;
    },
  };
}
