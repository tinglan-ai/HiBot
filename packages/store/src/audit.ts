import { allRows, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export type AuditVerdict = "allow" | "ask" | "deny";
export type AuditOutcome = "ok" | "error" | "denied" | "skipped";

export interface AuditRow {
  id: string;
  sessionId: string | null;
  messageId: string | null;
  toolName: string;
  argsPreview: string;
  fingerprint: string;
  verdict: AuditVerdict;
  outcome: AuditOutcome;
  ruleId: string;
  durationMs: number | null;
  createdAt: number;
}

export interface AuditInput {
  sessionId: string | null;
  messageId?: string | null;
  toolName: string;
  argsPreview: string;
  fingerprint: string;
  verdict: AuditVerdict;
  outcome: AuditOutcome;
  ruleId: string;
  durationMs?: number | null;
}

interface RawAudit {
  id: string;
  session_id: string | null;
  message_id: string | null;
  tool_name: string;
  args_preview: string;
  fingerprint: string;
  verdict: AuditVerdict;
  outcome: AuditOutcome;
  rule_id: string;
  duration_ms: number | null;
  created_at: number;
}

const toRow = (r: RawAudit): AuditRow => ({
  id: r.id,
  sessionId: r.session_id,
  messageId: r.message_id,
  toolName: r.tool_name,
  argsPreview: r.args_preview,
  fingerprint: r.fingerprint,
  verdict: r.verdict,
  outcome: r.outcome,
  ruleId: r.rule_id,
  durationMs: r.duration_ms,
  createdAt: r.created_at,
});

export function createAuditRepo(db: Db) {
  return {
    /** 追加一条审计。表是追加式的：这里只提供 append，不提供改和删。 */
    append(input: AuditInput): AuditRow {
      const row: AuditRow = {
        id: newId(),
        sessionId: input.sessionId,
        messageId: input.messageId ?? null,
        toolName: input.toolName,
        argsPreview: input.argsPreview,
        fingerprint: input.fingerprint,
        verdict: input.verdict,
        outcome: input.outcome,
        ruleId: input.ruleId,
        durationMs: input.durationMs ?? null,
        createdAt: Date.now(),
      };
      runStatement(
        db,
        `INSERT INTO tool_audit (id, session_id, message_id, tool_name, args_preview, fingerprint, verdict, outcome, rule_id, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.sessionId,
        row.messageId,
        row.toolName,
        row.argsPreview,
        row.fingerprint,
        row.verdict,
        row.outcome,
        row.ruleId,
        row.durationMs,
        row.createdAt,
      );
      return row;
    },

    listBySession(sessionId: string, limit = 50): AuditRow[] {
      // rowid 兜底：同一毫秒写入的多条 created_at 相同，只按时间排结果不确定。
      return allRows<RawAudit>(
        db,
        "SELECT * FROM tool_audit WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        sessionId,
        limit,
      ).map(toRow);
    },
  };
}
