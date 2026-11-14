import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export type AgentTier = "readonly" | "workspace" | "full";

export interface AgentRow {
  id: string;
  name: string;
  emoji: string;
  persona: string;
  /** 覆盖全局模型名；null = 用设置里那个 */
  model: string | null;
  tier: AgentTier;
  createdAt: number;
  updatedAt: number;
}

interface RawAgent {
  id: string;
  name: string;
  emoji: string;
  persona: string;
  model: string | null;
  tier: AgentTier;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const toRow = (r: RawAgent): AgentRow => ({
  id: r.id,
  name: r.name,
  emoji: r.emoji,
  persona: r.persona,
  model: r.model,
  tier: r.tier,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function createAgentsRepo(db: Db) {
  return {
    create(input: {
      name: string;
      emoji?: string;
      persona?: string;
      model?: string | null;
      tier?: AgentTier;
    }): AgentRow {
      const now = Date.now();
      const row: AgentRow = {
        id: newId(),
        name: input.name,
        emoji: input.emoji ?? "🤖",
        persona: input.persona ?? "",
        model: input.model ?? null,
        tier: input.tier ?? "workspace",
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(
        `INSERT INTO agents (id, name, emoji, persona, model, tier, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(row.id, row.name, row.emoji, row.persona, row.model, row.tier, row.createdAt, row.updatedAt);
      return row;
    },

    get(id: string): AgentRow | null {
      const raw = getRow<RawAgent>(db, "SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL", id);
      return raw ? toRow(raw) : null;
    },

    /** 按创建时间正序：Bot 列表的顺序要稳定，用户的心智里"第一个是我建的助理" */
    list(): AgentRow[] {
      return allRows<RawAgent>(
        db,
        "SELECT * FROM agents WHERE deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
      ).map(toRow);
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
        persona?: string | undefined;
        model?: string | null | undefined;
        tier?: AgentTier | undefined;
      },
    ): AgentRow | null {
      const current = this.get(id);
      if (!current) return null;
      runStatement(
        db,
        `UPDATE agents SET name = ?, emoji = ?, persona = ?, model = ?, tier = ?, updated_at = ? WHERE id = ?`,
        patch.name ?? current.name,
        patch.emoji ?? current.emoji,
        patch.persona ?? current.persona,
        patch.model === undefined ? current.model : patch.model,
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
        `INSERT INTO agents (id, name, emoji, persona, model, tier, created_at, updated_at)
         VALUES ('default', 'HiBot', '🤖', '', NULL, 'workspace', ?, ?)`,
      ).run(now, now);

      const created = this.get("default");
      // 刚插进去还读不到，只可能是数据库坏了——抛比返回 null 好，至少日志里看得见
      if (!created) throw new Error("默认 Bot 创建失败");
      return created;
    },
  };
}
