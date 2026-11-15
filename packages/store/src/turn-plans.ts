import { z } from "zod";
import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 群聊回合计划：一条用户消息唤醒了哪些 Bot、谁已经回完。
 *
 * 只给"多个参与者"的群聊用。单聊的回合一崩溃就没了，这是既有行为；
 * 群聊不行——用户等了半天，重启后只恢复挂起的那一只，其他同事永远不会接上。
 *
 * completed_ids 是"谁已经完整跑完这一轮"的事实：恢复时靠它排除已完成的人，
 * 绝不能因为重启就让模型把已经答过的话再答一遍（那是真金白银的请求）。
 */
export type TurnPlanStatus = "running" | "done" | "failed";

export interface TurnPlanRow {
  id: string;
  sessionId: string;
  userMessageId: string;
  responderIds: string[];
  completedIds: string[];
  status: TurnPlanStatus;
  createdAt: number;
  updatedAt: number;
}

interface RawTurnPlan {
  id: string;
  session_id: string;
  user_message_id: string;
  responder_ids: string;
  completed_ids: string;
  status: TurnPlanStatus;
  created_at: number;
  updated_at: number;
}

/**
 * JSON 列解析失败必须抛：恢复会据此决定谁还要跑、谁不能跑。
 * 静默退回空数组等于把"已经回过的人"重新跑一遍，或者把没回的人永远丢掉。
 */
function parseIds(raw: string, planId: string, column: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`回合计划 ${planId} 的 ${column} 不是合法 JSON，恢复需要完整名单，不能降级处理。`, {
      cause: error,
    });
  }
  const parsed = z.array(z.string()).safeParse(value);
  if (!parsed.success) {
    throw new Error(`回合计划 ${planId} 的 ${column} 结构不对：应为字符串数组。`);
  }
  return parsed.data;
}

const toRow = (r: RawTurnPlan): TurnPlanRow => ({
  id: r.id,
  sessionId: r.session_id,
  userMessageId: r.user_message_id,
  responderIds: parseIds(r.responder_ids, r.id, "responder_ids"),
  completedIds: parseIds(r.completed_ids, r.id, "completed_ids"),
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function createTurnPlansRepo(db: Db) {
  return {
    create(input: { sessionId: string; userMessageId: string; responderIds: readonly string[] }): TurnPlanRow {
      const now = Date.now();
      const id = newId();
      db.prepare(
        `INSERT INTO turn_plans (id, session_id, user_message_id, responder_ids, completed_ids, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 'running', ?, ?)`,
      ).run(id, input.sessionId, input.userMessageId, JSON.stringify(input.responderIds), now, now);
      return this.get(id) as TurnPlanRow;
    },

    get(id: string): TurnPlanRow | undefined {
      const raw = getRow<RawTurnPlan>(db, "SELECT * FROM turn_plans WHERE id = ?", id);
      return raw ? toRow(raw) : undefined;
    },

    /** 启动恢复只看 running：done/failed 已经结束，重启不重试。 */
    listRunning(): TurnPlanRow[] {
      return allRows<RawTurnPlan>(
        db,
        "SELECT * FROM turn_plans WHERE status = 'running' ORDER BY created_at ASC, rowid ASC",
      ).map(toRow);
    },

    /**
     * 某个会话里还没跑完的计划。
     *
     * 断点续跑跑完一只 Bot 之后要回来记账（见 host 的 markResumedInTurnPlan）：
     * 只在这一条会话里找，不会把别的会话的计划误标成已完成。
     */
    listRunningBySession(sessionId: string): TurnPlanRow[] {
      return allRows<RawTurnPlan>(
        db,
        "SELECT * FROM turn_plans WHERE session_id = ? AND status = 'running' ORDER BY created_at ASC, rowid ASC",
        sessionId,
      ).map(toRow);
    },

    /**
     * 一只参与者完整跑完这一轮。重复调用幂等（同一个 id 不会进两次）。
     *
     * 完成名单与状态同一条 UPDATE 写：两个参与者几乎同时完成时，
     * 先写的那个看到的还是 running，后写的那个才把 status 改成 done。
     * 中间崩溃最多留下一份"completed 已齐、status 还是 running"的计划，
     * 重启时不会重跑任何人（completed 名单就是排除依据），只会补成 done。
     */
    markCompleted(id: string, agentId: string): TurnPlanRow | undefined {
      const current = this.get(id);
      if (!current) return undefined;
      if (current.status !== "running") return current;
      const completed = current.completedIds.includes(agentId)
        ? current.completedIds
        : [...current.completedIds, agentId];
      const allDone = current.responderIds.every((responder) => completed.includes(responder));
      runStatement(
        db,
        "UPDATE turn_plans SET completed_ids = ?, status = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(completed),
        allDone ? "done" : "running",
        Date.now(),
        id,
      );
      return this.get(id);
    },

    /** 恢复失败/参与者被跳过：标记结束，下次启动不再反复试。 */
    markFailed(id: string): void {
      runStatement(
        db,
        "UPDATE turn_plans SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'running'",
        Date.now(),
        id,
      );
    },

    /** 会话被硬删时清掉（软删由恢复流程判 failed）；测试与清理用。 */
    deleteBySession(sessionId: string): number {
      const result = db.prepare("DELETE FROM turn_plans WHERE session_id = ?").run(sessionId);
      return Number(result.changes ?? 0);
    },
  };
}
