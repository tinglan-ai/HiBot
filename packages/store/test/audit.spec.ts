import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuditRepo } from "../src/audit.js";
import { openDb, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";

const MIGRATIONS = resolve(__dirname, "../migrations");

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hibot-audit-"));
  db = openDb(join(dir, "test.db"));
  migrate(db, MIGRATIONS);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const sample = (overrides: { sessionId: string | null }) => ({
  sessionId: overrides.sessionId,
  messageId: "msg-1",
  toolName: "fs.write",
  argsPreview: '{"path":"~/a.txt"}',
  fingerprint: "fp-1",
  verdict: "ask" as const,
  outcome: "ok" as const,
  ruleId: "rule.default",
  durationMs: 12,
});

describe("工具调用审计", () => {
  it("append 后能按会话查回，且不串到别的会话", () => {
    const sessions = createSessionsRepo(db);
    const audit = createAuditRepo(db);
    const s1 = sessions.create({ agentId: "a" });
    const s2 = sessions.create({ agentId: "a" });

    audit.append(sample({ sessionId: s1.id }));
    audit.append({ ...sample({ sessionId: s1.id }), toolName: "shell.exec" });
    audit.append(sample({ sessionId: s2.id }));

    const rows = audit.listBySession(s1.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.sessionId === s1.id)).toBe(true);
  });

  it("字段完整，camelCase 映射回来与写入一致", () => {
    const sessions = createSessionsRepo(db);
    const audit = createAuditRepo(db);
    const s = sessions.create({ agentId: "a" });

    const input = sample({ sessionId: s.id });
    const written = audit.append(input);
    const [loaded] = audit.listBySession(s.id);

    expect(written.id).toBeTruthy();
    expect(loaded).toEqual(written);
    expect(loaded).toMatchObject({
      sessionId: s.id,
      messageId: "msg-1",
      toolName: "fs.write",
      argsPreview: '{"path":"~/a.txt"}',
      fingerprint: "fp-1",
      verdict: "ask",
      outcome: "ok",
      ruleId: "rule.default",
      durationMs: 12,
    });
    expect(loaded?.createdAt).toBeGreaterThan(0);
  });

  it("sessionId 为空也能落库（会话之外的调用）", () => {
    const audit = createAuditRepo(db);

    const written = audit.append({ ...sample({ sessionId: null }), messageId: null, durationMs: null });
    const [loaded] = audit.listBySession("no-such-session");

    expect(loaded).toBeUndefined();
    expect(written.sessionId).toBeNull();
    expect(written.messageId).toBeNull();
    expect(written.durationMs).toBeNull();
    const count = db.prepare("SELECT COUNT(*) AS n FROM tool_audit").get() as { n: number };
    expect(count.n).toBe(1);
  });

  it("删除会话级联删除审计行", () => {
    const sessions = createSessionsRepo(db);
    const audit = createAuditRepo(db);
    const s = sessions.create({ agentId: "a" });
    audit.append(sample({ sessionId: s.id }));
    audit.append(sample({ sessionId: s.id }));

    db.prepare("DELETE FROM sessions WHERE id = ?").run(s.id);

    expect(audit.listBySession(s.id)).toHaveLength(0);
    const count = db.prepare("SELECT COUNT(*) AS n FROM tool_audit").get() as { n: number };
    expect(count.n).toBe(0);
  });

  it("按 created_at 倒序返回，limit 生效", () => {
    const sessions = createSessionsRepo(db);
    const audit = createAuditRepo(db);
    const s = sessions.create({ agentId: "a" });
    const first = audit.append(sample({ sessionId: s.id }));
    const second = audit.append(sample({ sessionId: s.id }));
    const third = audit.append(sample({ sessionId: s.id }));

    expect(audit.listBySession(s.id).map((r) => r.id)).toEqual([third.id, second.id, first.id]);
    expect(audit.listBySession(s.id, 2).map((r) => r.id)).toEqual([third.id, second.id]);
  });
});
