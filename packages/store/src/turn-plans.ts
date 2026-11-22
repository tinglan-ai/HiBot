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
  /**
   * 这次回复尝试的标识：一次 runReplies 调用一个。
   * 重试/重新生成会换新的 attempt，委派上限只数当前 attempt，旧 attempt 不拦路。
   */
  attemptId: string | null;
  responderIds: string[];
  completedIds: string[];
  status: TurnPlanStatus;
  /** 委派深度：0 = 用户这一轮直接唤醒的；>0 = 同事委派出来的回合 */
  delegationDepth: number;
  /** 发起委派的同事；非委派回合为 null */
  delegatedByAgentId: string | null;
  /** 委派时的那句交办原文 */
  delegationReason: string | null;
  /**
   * 委派者那条回复的 seq：恢复时上下文截到这里（含），
   * 被委派者才看得到交办它的那句话。非委派回合为 null。
   */
  delegationSourceSeq: number | null;
  createdAt: number;
  updatedAt: number;
}

interface RawTurnPlan {
  id: string;
  session_id: string;
  user_message_id: string;
  attempt_id: string | null;
  responder_ids: string;
  completed_ids: string;
  status: TurnPlanStatus;
  delegation_depth: number;
  delegated_by_agent_id: string | null;
  delegation_reason: string | null;
  delegation_source_seq: number | null;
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
  attemptId: r.attempt_id ?? null,
  responderIds: parseIds(r.responder_ids, r.id, "responder_ids"),
  completedIds: parseIds(r.completed_ids, r.id, "completed_ids"),
  status: r.status,
  delegationDepth: r.delegation_depth ?? 0,
  delegatedByAgentId: r.delegated_by_agent_id ?? null,
  delegationReason: r.delegation_reason ?? null,
  delegationSourceSeq: r.delegation_source_seq ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function createTurnPlansRepo(db: Db) {
  return {
    create(input: {
      sessionId: string;
      userMessageId: string;
      /** 这次回复尝试的标识：一次 runReplies 调用一个；不传 = 旧数据（NULL） */
      attemptId?: string | null;
      responderIds: readonly string[];
      /** 委派深度：0 = 用户直接唤醒的；>0 = 同事委派出来的回合 */
      delegationDepth?: number;
      delegatedByAgentId?: string | null;
      delegationReason?: string | null;
      delegationSourceSeq?: number | null;
    }): TurnPlanRow {
      const now = Date.now();
      const id = newId();
      db.prepare(
        `INSERT INTO turn_plans
           (id, session_id, user_message_id, attempt_id, responder_ids, completed_ids, status,
            delegation_depth, delegated_by_agent_id, delegation_reason, delegation_source_seq,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '[]', 'running', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.sessionId,
        input.userMessageId,
        input.attemptId ?? null,
        JSON.stringify(input.responderIds),
        input.delegationDepth ?? 0,
        input.delegatedByAgentId ?? null,
        input.delegationReason ?? null,
        input.delegationSourceSeq ?? null,
        now,
        now,
      );
      return this.get(id) as TurnPlanRow;
    },

    get(id: string): TurnPlanRow | undefined {
      const raw = getRow<RawTurnPlan>(db, "SELECT * FROM turn_plans WHERE id = ?", id);
      return raw ? toRow(raw) : undefined;
    },

    /**
     * 同一条用户消息跨 attempt 的委派合计（诊断用）。
     *
     * 上限不能按它判：重试换了新 attempt，旧 attempt 的计划不该再占新 attempt 的额度。
     */
    countDelegatedForUserMessage(userMessageId: string): number {
      const row = getRow<{ n: number }>(
        db,
        "SELECT COUNT(*) AS n FROM turn_plans WHERE user_message_id = ? AND delegation_depth > 0",
        userMessageId,
      );
      return row?.n ?? 0;
    },

    /**
     * 当前 attempt 已经落库的委派回合计——单轮最多 2 次 Bot→Bot 委派就是数它。
     *
     * 计数必须读库而不是读内存：进程在委派中途重启，内存里的计数器归零，
     * 重启后还能再委派 2 次，上限就形同虚设。
     */
    countDelegatedForAttempt(attemptId: string): number {
      const row = getRow<{ n: number }>(
        db,
        "SELECT COUNT(*) AS n FROM turn_plans WHERE attempt_id = ? AND delegation_depth > 0",
        attemptId,
      );
      return row?.n ?? 0;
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
