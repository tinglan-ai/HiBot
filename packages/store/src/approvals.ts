import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 待决有两种：pending（等用户当场点头）与 suspended（回合已挂起，断点在 turn_journal 里）。
 *
 * 分开是因为重启后的界面要说实话：pending 表示"那个回合还活着"，suspended 表示
 * "回合停住了，决定之后能接着跑"。两者在待办列表里都要出现——用户眼里都是"需要你"。
 */
export type ApprovalStatus = "pending" | "suspended" | "approved_once" | "approved_always" | "denied" | "expired";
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
  /**
   * 续跑失败的原因（HIB-061）。
   *
   * 只落在"已批准但没跑成"的审批上：进程重启后网关没了、Bot 被归档，或者续跑中途抛错。
   * 不能把它留在内存里——用户下次打开应用时，正是最需要看到"那次操作其实没执行"的时候。
   */
  resumeError: string | null;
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
  resume_error: string | null;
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
  resumeError: r.resume_error ?? null,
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

    /**
     * 幂等：已经是终态的审批再决定一次直接返回现状（《10-架构/04》§4.5）。
     *
     * 起点可以是 pending 或 suspended：suspended 是"重启后回合挂起、等这个决定"的状态，
     * 用户点的还是同一张卡。CAS 条件写成 IN (...) 而不是先查后改——两个并发的
     * decide 只有一个能把状态从待决改成终态。
     */
    decide(id: string, decision: "once" | "always" | "deny"): ApprovalRow | undefined {
      const current = this.get(id);
      if (!current) return undefined;
      if (current.status !== "pending" && current.status !== "suspended") return current;

      const status: ApprovalStatus =
        decision === "once" ? "approved_once" : decision === "always" ? "approved_always" : "denied";
      runStatement(
        db,
        "UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status IN ('pending', 'suspended')",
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
        .prepare(
          "UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status IN ('pending', 'suspended')",
        )
        .run(now, id);
      return Number(result.changes ?? 0) > 0;
    },

    /**
     * 启动时给上一进程留下的待决审批归类（HIB-064）。
     *
     * 以前是一律转 expired，理由是"等待者随进程没了"。有了回合断点之后这句话
     * 只对一半：有断点的审批能续跑，把它标成超时等于让用户看着一条能救回来的待办死掉。
     * 所以分成四类：
     * - 过期的一律 expired（有效期不因为重启而延长，US-021）
     * - 有断点的 → suspended，界面照常显示"需要你"，决定之后续跑
     * - 没断点的 → expired，等待者确实没了，点下去只会 409
     * - 已批准且断点还在 → 原样保留，启动时自动续跑。这是"批准后、执行前被杀"
     *   留下的现场；把断点删掉等于用户白点了一次批准。
     *
     * 顺带清掉断点对应审批已经不会再执行的行（denied/expired）：那种断点续不回来。
     * approved_* 不在此列——它可能只是还没来得及执行。
     */
    reclaimPending(now = Date.now()): { suspended: number; expired: number } {
      const expired = this.expireStale(now);
      runStatement(
        db,
        "DELETE FROM turn_journal WHERE approval_id NOT IN (SELECT id FROM approvals WHERE status IN ('pending', 'suspended', 'approved_once', 'approved_always'))",
      );
      const suspended = Number(
        db
          .prepare(
            "UPDATE approvals SET status = 'suspended' WHERE status = 'pending' AND id IN (SELECT approval_id FROM turn_journal)",
          )
          .run().changes ?? 0,
      );
      const orphans = Number(
        db
          .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'")
          .run(now).changes ?? 0,
      );
      return { suspended, expired: expired + orphans };
    },

    /**
     * 会话被删时把这批待决审批一起结掉。
     *
     * 用户删掉对话 = 不要这场对话里的操作了。留着 pending/suspended 只会让审批中心
     * 出现一堆点不动的卡，而断点续跑还会去执行一个用户已经放弃的操作。
     */
    expireBySession(sessionId: string, now = Date.now()): number {
      const result = db
        .prepare(
          "UPDATE approvals SET status = 'expired', decided_at = ? WHERE session_id = ? AND status IN ('pending', 'suspended')",
        )
        .run(now, sessionId);
      return Number(result.changes ?? 0);
    },

    /** 过期的待决审批转 expired（含挂起的：挂起不等于永不过期）。启动时与每次查询前各跑一次。 */
    expireStale(now = Date.now()): number {
      const result = db
        .prepare(
          "UPDATE approvals SET status = 'expired', decided_at = ? WHERE status IN ('pending', 'suspended') AND expires_at <= ?",
        )
        .run(now, now);
      return Number(result.changes ?? 0);
    },

    /**
     * 记下/清除续跑失败的原因。
     *
     * 写进库而不是只放内存，是因为失败最常见的场景恰恰是"进程刚重启、网关还没配好"：
     * 用户关掉应用去修配置，回来时这条记录必须还在，否则他永远不知道那次批准没执行。
     */
    setResumeError(id: string, reason: string | null): void {
      runStatement(db, "UPDATE approvals SET resume_error = ? WHERE id = ?", reason, id);
    },

    /**
     * 已批准但续跑不起来的审批。
     *
     * 它们已经是终态（不能再点批准），但操作没执行，必须混进「需要你」让用户看见。
     */
    listStuckResumes(): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE status IN ('approved_once', 'approved_always') AND resume_error IS NOT NULL ORDER BY created_at ASC",
      ).map(toRow);
    },

    /** 待办包含 suspended：挂起也是"需要你"，只是那个回合停住了等着。 */
    listPending(sessionId: string): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE session_id = ? AND status IN ('pending', 'suspended') ORDER BY created_at ASC",
        sessionId,
      ).map(toRow);
    },

    /** 跨会话的待审批。审批中心要能回答"现在有几件事在等我"，而不只是当前这个对话。 */
    listPendingAll(): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE status IN ('pending', 'suspended') ORDER BY created_at ASC",
      ).map(toRow);
    },

    /**
     * 审批历史（跨会话）。只收终态：pending/suspended 还在等用户决定，
     * 混进"已处理"列表只会越看越乱。
     * decided_at 可能撞在同一毫秒（过期清理与手动决定同毫秒发生），rowid DESC 兜底让顺序可复现。
     */
    listHistoryAll(limit = 50): ApprovalRow[] {
      return allRows<RawApproval>(
        db,
        "SELECT * FROM approvals WHERE status NOT IN ('pending', 'suspended') ORDER BY decided_at DESC, rowid DESC LIMIT ?",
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
