import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

export type ApprovalStatus = "pending" | "approved_once" | "approved_always" | "denied" | "expired";
export type GrantScope = "exact_args" | "command_text" | "path" | "host";

export interface ApprovalRow {
  id: string;
  sessionId: string;
  /** 发起这次操作的 Bot。群聊里同一会话有多只 Bot，靠 session.agentId 推会推错人 */
  agentId: string | null;
  toolName: string;
  description: string;
  reason: string;
  argsPreview: string;
  argsRaw: string;
  fingerprint: string;
  grantScope: GrantScope | null;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
}

interface RawApproval {
  id: string;
  session_id: string;
  agent_id: string | null;
  tool_name: string;
  description: string;
  reason: string;
  args_preview: string;
  args_raw: string;
  fingerprint: string;
  grant_scope: GrantScope | null;
  status: ApprovalStatus;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

const toRow = (r: RawApproval): ApprovalRow => ({
  id: r.id,
  sessionId: r.session_id,
  agentId: r.agent_id ?? null,
  toolName: r.tool_name,
  description: r.description,
  reason: r.reason,
  argsPreview: r.args_preview,
  argsRaw: r.args_raw,
  fingerprint: r.fingerprint,
  grantScope: r.grant_scope,
  status: r.status,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  decidedAt: r.decided_at,
});

export interface GrantRow {
  fingerprint: string;
  toolName: string;
  grantScope: GrantScope;
  createdAt: number;
  expiresAt: number;
}

interface RawGrant {
  fingerprint: string;
  tool_name: string;
  grant_scope: GrantScope;
  created_at: number;
  expires_at: number;
}

const toGrant = (r: RawGrant): GrantRow => ({
  fingerprint: r.fingerprint,
  toolName: r.tool_name,
  grantScope: r.grant_scope,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

export function createApprovalsRepo(db: Db) {
  return {
    create(input: {
      sessionId: string;
      /** 哪只 Bot 想干的（群聊必需；单聊不传则为 null） */
      agentId?: string | null;
      toolName: string;
      description: string;
      reason: string;
      argsPreview: string;
      argsRaw: string;
      fingerprint: string;
      grantScope: GrantScope | null;
      ttlMs: number;
    }): ApprovalRow {
      const now = Date.now();
      const id = newId();
      db.prepare(
        `INSERT INTO approvals (id, session_id, agent_id, tool_name, description, reason, args_preview, args_raw, fingerprint, grant_scope, status, created_at, expires_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
      ).run(
        id,
        input.sessionId,
        input.agentId ?? null,
        input.toolName,
        input.description,
        input.reason,
        input.argsPreview,
        input.argsRaw,
        input.fingerprint,
        input.grantScope,
        now,
        now + input.ttlMs,
      );
      return this.get(id) as ApprovalRow;
    },

    get(id: string): ApprovalRow | undefined {
      const raw = getRow<RawApproval>(db, "SELECT * FROM approvals WHERE id = ?", id);
      return raw ? toRow(raw) : undefined;
    },

    /** 幂等：已经是终态的审批再决定一次直接返回现状（《10-架构/04》§4.5）。 */
    decide(id: string, decision: "once" | "always" | "deny"): ApprovalRow | undefined {
      const current = this.get(id);
      if (!current) return undefined;
      if (current.status !== "pending") return current;

      const status: ApprovalStatus =
        decision === "once" ? "approved_once" : decision === "always" ? "approved_always" : "denied";
      runStatement(
        db,
        "UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
        status,
        Date.now(),
        id,
      );
      return this.get(id);
    },

    /**
     * 把一条待决审批标成超时（用户中断回合时用）。
     *
     * 为什么不是 deny：审批历史记录的是"它想动我什么、我准了没有"。
     * 用户点的是"停止"，把它记成"拒绝"会伪造一次否决——下次翻历史会误读。
     */
    expire(id: string, now = Date.now()): boolean {
      const result = db
        .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'")
        .run(now, id);
      return Number(result.changes ?? 0) > 0;
    },

    /**
     * 进程启动时把上一进程留下的 pending 全部转 expired。
     *
     * 审批的"等待者"是一个内存里的 Promise：进程一死，那个回合就没了。
     * 这些行如果留在 pending，界面会一直显示"等你决定"，点下去只会拿到 409——
     * 用户被一个永远处理不掉的红点吊着。诚实的做法是标记超时，让它在历史里留痕。
     */
    expireAllPending(now = Date.now()): number {
      const result = db
        .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'")
        .run(now);
      return Number(result.changes ?? 0);
    },

    /** 过期的待决审批转 expired。启动时与每次查询前各跑一次。 */
    expireStale(now = Date.now()): number {
      const result = db
        .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?")
        .run(now, now);
      return Number(result.changes ?? 0);
    },

    listPending(sessionId: string): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC",
        sessionId,
      ).map(toRow);
    },

    /** 跨会话的待审批。审批中心要能回答"现在有几件事在等我"，而不只是当前这个对话。 */
    listPendingAll(): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC",
      ).map(toRow);
    },

    /**
     * 审批历史（跨会话）。只收终态：pending 还在等用户决定，混进"已处理"列表只会越看越乱。
     * decided_at 可能撞在同一毫秒（过期清理与手动决定同毫秒发生），rowid DESC 兜底让顺序可复现。
     */
    listHistoryAll(limit = 50): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE status != 'pending' ORDER BY decided_at DESC, rowid DESC LIMIT ?",
        limit,
      ).map(toRow);
    },

    /**
     * 指纹 → 当初那次"批准并记住"的描述。
     *
     * 授权表里只有指纹，用户看到一串 sha256 没法判断该不该撤销。
     * 这里按 decided_at 正序覆盖，最后留下的是最近一次，正好是"他还记得的那一次"。
     */
    latestByFingerprint(): Map<string, { description: string; argsPreview: string }> {
      const rows = allRows<Pick<RawApproval, "fingerprint" | "description" | "args_preview">>(
        db,
        "SELECT fingerprint, description, args_preview FROM approvals WHERE status = 'approved_always' ORDER BY decided_at ASC",
      );
      const map = new Map<string, { description: string; argsPreview: string }>();
      for (const row of rows) {
        map.set(row.fingerprint, { description: row.description, argsPreview: row.args_preview });
      }
      return map;
    },

    listBySession(sessionId: string, limit = 50): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
        sessionId,
        limit,
      ).map(toRow);
    },
  };
}

export function createGrantsRepo(db: Db) {
  return {
    add(input: { fingerprint: string; toolName: string; grantScope: GrantScope; ttlMs: number }): void {
      const now = Date.now();
      db.prepare(
        `INSERT INTO grants (fingerprint, tool_name, grant_scope, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET expires_at = excluded.expires_at, created_at = excluded.created_at`,
      ).run(input.fingerprint, input.toolName, input.grantScope, now, now + input.ttlMs);
    },

    /** 返回当前有效的指纹集合，供 decide() 直接判定。 */
    activeFingerprints(now = Date.now()): string[] {
      return allRows<{ fingerprint: string }>(db, "SELECT fingerprint FROM grants WHERE expires_at > ?", now).map(
        (r) => r.fingerprint,
      );
    },

    /** 给设置页看的完整列表：用户有权知道自己批准过什么。 */
    list(now = Date.now()): GrantRow[] {
      return allRows<RawGrant>(
        db,
        "SELECT * FROM grants WHERE expires_at > ? ORDER BY created_at DESC, rowid DESC",
        now,
      ).map(toGrant);
    },

    /** 撤销。返回 false 表示本来就没有这条。 */
    remove(fingerprint: string): boolean {
      const result = db.prepare("DELETE FROM grants WHERE fingerprint = ?").run(fingerprint);
      return Number(result.changes ?? 0) > 0;
    },

    purgeExpired(now = Date.now()): void {
      runStatement(db, "DELETE FROM grants WHERE expires_at <= ?", now);
    },
  };
}
