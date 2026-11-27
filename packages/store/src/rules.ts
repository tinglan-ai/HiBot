import { allRows, getRow, type Db } from "./db.js";
import { newId } from "./ids.js";

/** 最近一次运行的结果。与协议层的 RuleRunStatus 同一套字面量，别各写一份 */
export type RuleRunStatus = "ok" | "failed" | "skipped";

/**
 * 一条定时规则。
 *
 * 时间列是 ISO 字符串而不是 epoch ms（与库里 0025 的 TEXT 对齐，也与协议同形）：
 * cron 是"按墙上时间"算的，读日志时看到 "2026-11-28T09:00:00" 不必再换算一次。
 */
export interface RuleRow {
  id: string;
  agentId: string;
  name: string;
  prompt: string;
  cron: string;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: RuleRunStatus | null;
  lastSessionId: string | null;
  /** 连续失败次数，成功一次清零 */
  failCount: number;
  /** 自动暂停的原因；null = 没被自动暂停过（用户手动关的开关不写原因） */
  pausedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawRule {
  id: string;
  agent_id: string;
  name: string;
  prompt: string;
  cron: string;
  /** SQLite 没有布尔类型，落的是 1/0 */
  enabled: number;
  last_run_at: string | null;
  last_status: RuleRunStatus | null;
  last_session_id: string | null;
  fail_count: number;
  paused_reason: string | null;
  created_at: string;
  updated_at: string;
}

const toRow = (raw: RawRule): RuleRow => ({
  id: raw.id,
  agentId: raw.agent_id,
  name: raw.name,
  prompt: raw.prompt,
  cron: raw.cron,
  enabled: raw.enabled === 1,
  lastRunAt: raw.last_run_at,
  lastStatus: raw.last_status,
  lastSessionId: raw.last_session_id,
  failCount: raw.fail_count,
  pausedReason: raw.paused_reason,
  createdAt: raw.created_at,
  updatedAt: raw.updated_at,
});

/** 当前时刻的 ISO 串。全模块只从这里取时间，省得三个地方各写一次 new Date() */
function nowIso(): string {
  return new Date().toISOString();
}

export interface CreateRuleRowInput {
  agentId: string;
  name: string;
  prompt: string;
  cron: string;
  /** 省略时是启用的：建了一条却默认关着，用户会以为没保存上 */
  enabled?: boolean;
}

export function createRulesRepo(db: Db) {
  return {
    /**
     * 建一条规则。
     *
     * 不在这里校验 cron：校验是信任边界上的事（routes 用协议的 zod），
     * 仓储只负责存取。把校验写两份，迟早出现"一条能存进去但永远不跑的规则"。
     */
    create(input: CreateRuleRowInput): RuleRow {
      const now = nowIso();
      const row: RuleRow = {
        id: newId(),
        agentId: input.agentId,
        name: input.name,
        prompt: input.prompt,
        cron: input.cron,
        enabled: input.enabled ?? true,
        lastRunAt: null,
        lastStatus: null,
        lastSessionId: null,
        failCount: 0,
        pausedReason: null,
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(
        `INSERT INTO rules (id, agent_id, name, prompt, cron, enabled, fail_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        row.id,
        row.agentId,
        row.name,
        row.prompt,
        row.cron,
        row.enabled ? 1 : 0,
        row.createdAt,
        row.updatedAt,
      );
      return row;
    },

    get(id: string): RuleRow | null {
      const raw = getRow<RawRule>(db, "SELECT * FROM rules WHERE id = ?", id);
      return raw ? toRow(raw) : null;
    },

    /**
     * 列表。按创建时间正序（用户建规则的顺序就是他心里的顺序），
     * 同一毫秒建的用 rowid 兜底——SQLite 不保证稳定序。
     */
    list(agentId?: string): RuleRow[] {
      if (agentId === undefined) {
        return allRows<RawRule>(db, "SELECT * FROM rules ORDER BY created_at ASC, rowid ASC").map(toRow);
      }
      return allRows<RawRule>(
        db,
        "SELECT * FROM rules WHERE agent_id = ? ORDER BY created_at ASC, rowid ASC",
        agentId,
      ).map(toRow);
    },

    /**
     * 该被排期的规则：启用着，且不是被自动暂停的。
     *
     * 两个条件看起来重复（自动暂停同时会置 enabled = 0），但各挡一种情况：
     * 用户手动关掉时只有 enabled = 0，而历史数据里可能存在"paused_reason 还在、
     * enabled 被手工改回 1"的行——那种行说明有人执意要它跑，不该被调度器悄悄跳过。
     */
    listDue(): RuleRow[] {
      return allRows<RawRule>(
        db,
        "SELECT * FROM rules WHERE enabled = 1 AND paused_reason IS NULL ORDER BY created_at ASC, rowid ASC",
      ).map(toRow);
    },

    /**
     * 局部更新。
     *
     * 启用/停用这条路径顺手把暂停痕迹清干净，而不是让每个调用方各记一遍：
     *   · 重新启用 = "再给它三次机会"，所以 pausedReason 与 failCount 都清零；
     *   · 手动停用 = 用户自己关的，不该在界面上挂着"连续 3 次失败"这种他不知情的原因。
     */
    update(
      id: string,
      patch: {
        name?: string | undefined;
        prompt?: string | undefined;
        cron?: string | undefined;
        enabled?: boolean | undefined;
      },
    ): RuleRow | null {
      const current = this.get(id);
      if (current === null) return null;

      const enabled = patch.enabled ?? current.enabled;
      const toggled = patch.enabled !== undefined && patch.enabled !== current.enabled;
      const failCount = toggled && enabled ? 0 : current.failCount;
      const pausedReason = toggled ? null : current.pausedReason;

      db.prepare(
        `UPDATE rules SET name = ?, prompt = ?, cron = ?, enabled = ?, fail_count = ?, paused_reason = ?, updated_at = ?
          WHERE id = ?`,
      ).run(
        patch.name ?? current.name,
        patch.prompt ?? current.prompt,
        patch.cron ?? current.cron,
        enabled ? 1 : 0,
        failCount,
        pausedReason,
        nowIso(),
        id,
      );
      return this.get(id);
    },

    remove(id: string): boolean {
      const result = db.prepare("DELETE FROM rules WHERE id = ?").run(id);
      return Number(result.changes) > 0;
    },

    /**
     * 只刷新"最近一次开始运行"的时间戳（不动结果）。
     *
     * 为什么和 markRun 分开：一轮可能跑好几分钟，而下次时刻是从 last_run_at 往后算的。
     * 跑的过程中不先写这一列，调度器重排时会认为"上次之后那一刻还没到"，把同一条规则
     * 再排一遍（表现为同一分钟里开两轮）。先落时间戳之后，即使这一轮最终失败，
     * 下次也从这一刻往后算——这正是"失败不会立刻无脑重试"所需要的。
     */
    touchRun(id: string, at: string): RuleRow | null {
      const result = db
        .prepare(
          `UPDATE rules
              SET last_run_at = CASE WHEN last_run_at IS NULL OR ? > last_run_at THEN ? ELSE last_run_at END,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(at, at, at, id);
      if (Number(result.changes) === 0) return null;
      return this.get(id);
    },

    /**
     * 记一次运行结果，并返回更新后的整行（调用方要靠 failCount 决定要不要自动暂停）。
     *
     * failCount 在 SQL 里算而不是"读出来 +1 再写回"：两条规则并发跑、或者同一秒里
     * 手动运行与定时运行撞上，读改写会丢一次计数，而丢掉的正好是"第 3 次失败"。
     * skipped 不动计数：它不是失败（用户设的就是"错过就算了"），也不该清零。
     */
    markRun(
      id: string,
      input: { at: string; status: RuleRunStatus; sessionId: string | null },
    ): RuleRow | null {
      const result = db
        .prepare(
          `UPDATE rules
              SET last_run_at = CASE WHEN last_run_at IS NULL OR ? > last_run_at THEN ? ELSE last_run_at END,
                  last_status = ?,
                  last_session_id = ?,
                  fail_count = CASE
                                 WHEN ? = 'failed' THEN fail_count + 1
                                 WHEN ? = 'ok' THEN 0
                                 ELSE fail_count
                               END,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(input.at, input.at, input.status, input.sessionId, input.status, input.status, input.at, id);
      if (Number(result.changes) === 0) return null;
      return this.get(id);
    },

    /**
     * 自动暂停：关掉调度并写明原因。
     *
     * 原因必须落库：用户下次打开设置看到的是一个自己没动过的关闭开关，
     * 没有这句话他只会以为界面坏了，或者更糟——以为规则还在跑。
     */
    pause(id: string, reason: string): RuleRow | null {
      const result = db
        .prepare("UPDATE rules SET enabled = 0, paused_reason = ?, updated_at = ? WHERE id = ?")
        .run(reason, nowIso(), id);
      if (Number(result.changes) === 0) return null;
      return this.get(id);
    },
  };
}

/** 仓储的类型别名：宿主侧按结构注入用，不必 import 整个 store 的工厂 */
export type RulesRepo = ReturnType<typeof createRulesRepo>;
