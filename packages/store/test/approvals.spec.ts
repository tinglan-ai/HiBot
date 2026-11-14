import { describe, expect, it } from "vitest";
import { createApprovalsRepo, type ApprovalRow } from "../src/approvals.js";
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

describe("expireAllPending（进程启动清理）", () => {
  it("把所有 pending 转成 expired，已经决定的不动", () => {
    const { db, session, approvals } = setup();
    const a = addApproval(approvals, session.id);
    const b = addApproval(approvals, session.id, { toolName: "fs.read" });
    const decided = addApproval(approvals, session.id, { toolName: "shell.run" });
    approvals.decide(decided.id, "deny");

    // 启动时 unique 的时间戳：用户能在历史里看到"这一条是上一个进程留下的"
    expect(approvals.expireAllPending(12_345)).toBe(2);
    expect(approvals.get(a.id)?.status).toBe("expired");
    expect(approvals.get(a.id)?.decidedAt).toBe(12_345);
    expect(approvals.get(b.id)?.status).toBe("expired");
    expect(approvals.get(decided.id)?.status, "已经决定过的不能被改写").toBe("denied");

    // 再跑一次没有可清理的：启动流程可能因为崩溃重入
    expect(approvals.expireAllPending()).toBe(0);
    db.close();
  });
});
