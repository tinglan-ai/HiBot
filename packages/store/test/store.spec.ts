import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSessionsRepo } from "../src/sessions.js";

const MIGRATIONS = resolve(__dirname, "../migrations");

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hibot-store-"));
  db = openDb(join(dir, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("迁移", () => {
  // 不硬编码版本号：每加一个迁移就要改测试，等于测试在阻止演进
  const migrationFiles = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .toSorted();

  it("从空库迁到最新版本", () => {
    const result = migrate(db, MIGRATIONS);
    expect(result.from).toBe(0);
    expect(result.to).toBe(migrationFiles.length);
    expect(result.applied).toEqual(migrationFiles);
  });

  it("重复执行是幂等的", () => {
    migrate(db, MIGRATIONS);
    const again = migrate(db, MIGRATIONS);
    expect(again.applied).toEqual([]);
    expect(again.to).toBe(again.from);
  });
});

describe("会话", () => {
  it("创建后能按 agent 列出，按 updated_at 倒序", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const a = sessions.create({ agentId: "agent-1", title: "第一个" });
    const b = sessions.create({ agentId: "agent-1", title: "第二个" });

    const list = sessions.list("agent-1");
    expect(list.map((s) => s.id)).toEqual([b.id, a.id]);
  });

  it("rename 改标题但不碰 updated_at（改名不算活跃）", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const old = sessions.create({ agentId: "agent-1" });
    const recent = sessions.create({ agentId: "agent-1" });

    // 手动把 old 的 updated_at 压到很久以前：断言不依赖两次 create 的时间差
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(1_000, old.id);
    sessions.rename(old.id, "上个季度那个话题");

    const renamed = sessions.get(old.id);
    expect(renamed?.title).toBe("上个季度那个话题");
    // 真正要守的：改名不会把它从列表底部顶上来
    expect(renamed?.updatedAt).toBe(1_000);
    expect(sessions.list("agent-1").map((s) => s.id)).toEqual([recent.id, old.id]);
  });
});

describe("消息", () => {
  it("seq 在会话内单调递增，且跨会话独立", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s1 = sessions.create({ agentId: "a" });
    const s2 = sessions.create({ agentId: "a" });

    expect(messages.append({ sessionId: s1.id, role: "user" }).message.seq).toBe(1);
    expect(messages.append({ sessionId: s1.id, role: "assistant" }).message.seq).toBe(2);
    expect(messages.append({ sessionId: s2.id, role: "user" }).message.seq).toBe(1);
  });

  it("同一 clientMessageId 重复提交不会制造重复消息（幂等）", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });

    const first = messages.append({ sessionId: s.id, role: "user", clientMessageId: "c-1" });
    const second = messages.append({ sessionId: s.id, role: "user", clientMessageId: "c-1" });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.message.id).toBe(first.message.id);
    expect(messages.listBySession(s.id)).toHaveLength(1);
  });

  it("片段按 ordinal 有序，增量追加到同一片段", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const m = messages.append({ sessionId: s.id, role: "assistant" }).message;

    const part = messages.appendPart({ messageId: m.id, kind: "text" });
    messages.appendToPart(part.id, "你好");
    messages.appendToPart(part.id, "，世界");

    const loaded = messages.listBySession(s.id);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.parts).toHaveLength(1);
    expect(loaded[0]?.parts[0]?.content).toBe("你好，世界");
  });

  it("删除会话级联删除消息与片段", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const m = messages.append({ sessionId: s.id, role: "user" }).message;
    messages.appendPart({ messageId: m.id, kind: "text", content: "x" });

    db.prepare("DELETE FROM sessions WHERE id = ?").run(s.id);
    expect(messages.listBySession(s.id)).toHaveLength(0);
    const parts = db.prepare("SELECT COUNT(*) AS n FROM message_parts").get() as { n: number };
    expect(parts.n).toBe(0);
  });
});
