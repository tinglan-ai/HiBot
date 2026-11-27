import { describe, expect, it } from "vitest";
import { createApprovalsRepo, type ApprovalRow } from "../src/approvals.js";
import { createJournalRepo } from "../src/journal.js";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";

function freshDb(): Db {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  return db;
}

/** approvals.session_id 有外键，先造一个会话；三个查询方法都不关心审批的业务字段。 */
function setup() {
  const db = freshDb();
  const session = createSessionsRepo(db).create({ agentId: "default" });
  return { db, session, approvals: createApprovalsRepo(db) };
}

function addApproval(
  approvals: ReturnType<typeof createApprovalsRepo>,
  sessionId: string,
  input: { toolName?: string; ttlMs?: number } = {},
): ApprovalRow {
  return approvals.create({
    sessionId,
    toolName: input.toolName ?? "fs.write",
    description: "写一个文件",
    reason: "需要你确认",
    argsPreview: "a.txt",
    argsRaw: '{"path":"a.txt"}',
    fingerprint: "fp",
    grantScope: "exact_args",
    ttlMs: input.ttlMs ?? 60_000,
  });
}

describe("审批历史", () => {
  it("只含终态：待决的不出现", () => {
    const { db, session, approvals } = setup();
    const pending = addApproval(approvals, session.id);
    const approved = addApproval(approvals, session.id, { toolName: "fs.read" });
    approvals.decide(approved.id, "once");
    const denied = addApproval(approvals, session.id, { toolName: "shell.run" });
    approvals.decide(denied.id, "deny");
    // ttl 已经是负的，过期清理会把它转成 expired（同样是终态）
    const expired = addApproval(approvals, session.id, { toolName: "fs.delete", ttlMs: -1 });
    expect(approvals.expireStale()).toBe(1);

    const history = approvals.listHistoryAll();
    expect(history).toHaveLength(3);
    expect(history.map((a) => a.id)).not.toContain(pending.id);
    expect(history.every((a) => a.status !== "pending")).toBe(true);
    expect(history.map((a) => a.id)).toEqual(expect.arrayContaining([approved.id, denied.id, expired.id]));
    // 查询没有副作用：待决的那条还在待决列表里
    expect(approvals.listPendingAll().map((a) => a.id)).toEqual([pending.id]);
    db.close();
  });

  it("按 decided_at 倒序，同一时刻按 rowid 倒序", () => {
    const { db, session, approvals } = setup();
    const a = addApproval(approvals, session.id, { toolName: "a" });
    const b = addApproval(approvals, session.id, { toolName: "b" });
    const c = addApproval(approvals, session.id, { toolName: "c" });
    for (const id of [a.id, b.id, c.id]) approvals.decide(id, "once");

    // 直接写死时间：连点三次会落在同一毫秒，那样测到的只是 rowid 而不是 decided_at
    db.prepare("UPDATE approvals SET decided_at = ? WHERE id = ?").run(300, a.id);
    db.prepare("UPDATE approvals SET decided_at = ? WHERE id = ?").run(100, b.id);
    db.prepare("UPDATE approvals SET decided_at = ? WHERE id = ?").run(200, c.id);
    expect(approvals.listHistoryAll().map((r) => r.id)).toEqual([a.id, c.id, b.id]);

    // 并列时后插入的排前面；否则同一毫秒的两条每次刷新顺序都可能变
    db.prepare("UPDATE approvals SET decided_at = 500 WHERE id IN (?, ?)").run(b.id, c.id);
    expect(approvals.listHistoryAll().map((r) => r.id)).toEqual([c.id, b.id, a.id]);
    db.close();
  });

  it("limit 生效：默认 50 条，取的是最新的一段", () => {
    const { db, session, approvals } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) {
      const row = addApproval(approvals, session.id, { toolName: `tool-${i}` });
      approvals.decide(row.id, "once");
      db.prepare("UPDATE approvals SET decided_at = ? WHERE id = ?").run(1000 + i, row.id);
      ids.push(row.id);
    }

    const all = approvals.listHistoryAll();
    expect(all).toHaveLength(50);
    expect(all[0]?.id).toBe(ids[50]);
    expect(approvals.listHistoryAll(2).map((r) => r.id)).toEqual([ids[50], ids[49]]);
    db.close();
  });
});

describe("resumeError（续跑失败）", () => {
  it("写进库，可读回、可清除；待办查询能捞出已批准但没执行的断点", () => {
    const { db, session, approvals } = setup();
    const stuck = addApproval(approvals, session.id);
    approvals.decide(stuck.id, "once");
    approvals.setResumeError(stuck.id, "网关没了，操作尚未执行");

    expect(approvals.get(stuck.id)?.resumeError).toBe("网关没了，操作尚未执行");
    expect(approvals.listStuckResumes().map((a) => a.id)).toEqual([stuck.id]);
    // 它不是待决：点不了批准，但必须单独捞出来给用户看
    expect(approvals.listPendingAll()).toEqual([]);

    approvals.setResumeError(stuck.id, null);
    expect(approvals.get(stuck.id)?.resumeError).toBeNull();
    expect(approvals.listStuckResumes()).toEqual([]);
    db.close();
  });
});

describe("revoke（复核未通过，批次 A2）", () => {
  it("已批准的能改判成 revoked；revoked 是终态，再决定与超时清理都不动它", () => {
    const { db, session, approvals } = setup();
    const approved = addApproval(approvals, session.id);
    approvals.decide(approved.id, "once");
    const decidedAt = approvals.get(approved.id)?.decidedAt;

    expect(approvals.revoke(approved.id, "这个目录不允许访问：D:\\work\\.git", 999)).toBe(true);
    const row = approvals.get(approved.id);
    expect(row?.status, "批准过但没执行，不能再写着 approved").toBe("revoked");
    expect(row?.revokedReason).toContain(".git");
    expect(row?.revokedAt).toBe(999);
    expect(row?.decidedAt, "用户点批准的时间要留着，不被复核时刻覆盖").toBe(decidedAt);

    // 终态：再决定只能拿回现状（路由层据此 409），超时清理也不许把它改成 expired
    expect(approvals.decide(approved.id, "deny")?.status).toBe("revoked");
    expect(approvals.expire(approved.id)).toBe(false);
    expect(approvals.get(approved.id)?.status).toBe("revoked");
    // 待办里没有它，历史里有——用户翻得到"我批过，但没执行"
    expect(approvals.listPendingAll()).toEqual([]);
    expect(approvals.listHistoryAll().map((a) => a.id)).toContain(approved.id);
    db.close();
  });

  it("已经是拒绝/超时的不会被复核改判覆盖：别的结论不能被这次改判重新解释", () => {
    const { db, session, approvals } = setup();
    const denied = addApproval(approvals, session.id, { toolName: "fs.read" });
    approvals.decide(denied.id, "deny");
    const expired = addApproval(approvals, session.id, { toolName: "fs.write", ttlMs: -1 });
    approvals.expireStale();

    expect(approvals.revoke(denied.id, "复核没过")).toBe(false);
    expect(approvals.revoke(expired.id, "复核没过")).toBe(false);
    expect(approvals.get(denied.id)?.status).toBe("denied");
    expect(approvals.get(expired.id)?.status).toBe("expired");
    db.close();
  });
});

describe("expire（中断回合）", () => {
  it("只把 pending 转成 expired，已决定的不会被改写", () => {
    const { db, session, approvals } = setup();
    const pending = addApproval(approvals, session.id);
    const decided = addApproval(approvals, session.id, { toolName: "fs.read" });
    approvals.decide(decided.id, "deny");

    expect(approvals.expire(pending.id, 999)).toBe(true);
    expect(approvals.get(pending.id)?.status).toBe("expired");
    expect(approvals.get(pending.id)?.decidedAt).toBe(999);
    // 已经是终态的不动：中断不该把一次真正的拒绝改成超时
    expect(approvals.expire(decided.id)).toBe(false);
    expect(approvals.get(decided.id)?.status).toBe("denied");
    db.close();
  });
});

/** 造一条断点：只有 approvalId 与被测行为有关，其余字段给最小可用值 */
function addJournal(
  journal: ReturnType<typeof createJournalRepo>,
  sessionId: string,
  approvalId: string,
  messageId: string,
): void {
  journal.create({
    sessionId,
    agentId: null,
    messageId,
    toolPartId: "part-1",
    approvalId,
    toolCallId: "call-1",
    toolName: "fs.write",
    arguments: "{}",
    pendingCalls: [],
    chatMessages: [{ role: "user", content: "写个文件" }],
    remainingRounds: 3,
    userText: "写个文件",
    requestedTools: [],
    authorName: "HiBot",
    participants: null,
  });
}

describe("reclaimPending（进程启动清理）", () => {
  it("有断点的转 suspended，没断点的转 expired，已经决定的不动", () => {
    const { db, session, approvals } = setup();
    const journal = createJournalRepo(db);
    const resumable = addApproval(approvals, session.id);
    const orphan = addApproval(approvals, session.id, { toolName: "fs.read" });
    const decided = addApproval(approvals, session.id, { toolName: "shell.run" });
    approvals.decide(decided.id, "deny");
    addJournal(journal, session.id, resumable.id, "msg-1");

    // 启动时 unique 的时间戳：用户能在历史里看到"这一条是上一个进程留下的"
    const result = approvals.reclaimPending(12_345);
    expect(result).toEqual({ suspended: 1, expired: 1 });
    expect(approvals.get(resumable.id)?.status, "有断点就能续跑，不能判死").toBe("suspended");
    expect(approvals.get(orphan.id)?.status).toBe("expired");
    expect(approvals.get(orphan.id)?.decidedAt).toBe(12_345);
    expect(approvals.get(decided.id)?.status, "已经决定过的不能被改写").toBe("denied");
    expect(journal.getByApproval(resumable.id), "续跑还要用这个断点，不能删").toBeDefined();

    // 再跑一次什么都不做：启动流程可能因为崩溃重入，挂起的不该被反复计数
    expect(approvals.reclaimPending()).toEqual({ suspended: 0, expired: 0 });
    db.close();
  });

  it("过期的一律 expired，哪怕有断点——重启不延长审批有效期", () => {
    const { db, session, approvals } = setup();
    const journal = createJournalRepo(db);
    const stale = addApproval(approvals, session.id, { ttlMs: -1 });
    addJournal(journal, session.id, stale.id, "msg-1");

    expect(approvals.reclaimPending().expired).toBe(1);
    expect(approvals.get(stale.id)?.status).toBe("expired");
    expect(journal.getByApproval(stale.id), "续不回来的断点不能留着招第二次执行").toBeUndefined();
    db.close();
  });

  it("已批准但未执行的断点必须保留：用户点过的批准不能被启动清理抹掉", () => {
    const { db, session, approvals } = setup();
    const journal = createJournalRepo(db);
    const approved = addApproval(approvals, session.id);
    approvals.decide(approved.id, "once");
    addJournal(journal, session.id, approved.id, "msg-1");

    expect(approvals.reclaimPending()).toEqual({ suspended: 0, expired: 0 });
    expect(approvals.get(approved.id)?.status, "已决定的审批不能被改写").toBe("approved_once");
    expect(journal.getByApproval(approved.id), "批准后执行前崩溃的断点是唯一恢复现场").toBeDefined();
    db.close();
  });

  it("挂起的审批决定后要能进历史，不能还挂在待办里", () => {
    const { db, session, approvals } = setup();
    const journal = createJournalRepo(db);
    const suspended = addApproval(approvals, session.id);
    addJournal(journal, session.id, suspended.id, "msg-1");
    approvals.reclaimPending();

    expect(approvals.listPendingAll().map((a) => a.id)).toContain(suspended.id);
    expect(approvals.listHistoryAll().map((a) => a.id)).not.toContain(suspended.id);

    expect(approvals.decide(suspended.id, "once")?.status).toBe("approved_once");
    expect(approvals.listPendingAll()).toEqual([]);
    expect(approvals.listHistoryAll().map((a) => a.id)).toEqual([suspended.id]);
    db.close();
  });
});
