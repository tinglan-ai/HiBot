import { describe, expect, it } from "vitest";
import { createJournalRepo, type JournalInput } from "../src/journal.js";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSessionsRepo } from "../src/sessions.js";

function freshDb(): Db {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  return db;
}

function setup() {
  const db = freshDb();
  const sessions = createSessionsRepo(db);
  const session = sessions.create({ agentId: "default" });
  // 断点要挂在一条真实的 assistant 消息上：续跑复用的就是那张工具卡
  const message = createMessagesRepo(db).append({ sessionId: session.id, role: "assistant" }).message;
  return { db, session, message, journal: createJournalRepo(db) };
}

function input(sessionId: string, messageId: string, approvalId = "ap-1"): JournalInput {
  return {
    sessionId,
    agentId: "default",
    messageId,
    toolPartId: "part-1",
    approvalId,
    toolCallId: "call-1",
    toolName: "delete_path",
    arguments: '{"path":"D:/w/a.txt"}',
    pendingCalls: [{ id: "call-2", name: "read_file", arguments: '{"path":"D:/w/b.txt"}' }],
    chatMessages: [
      { role: "system", content: "你是 HiBot" },
      { role: "user", content: "把文件删了" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "delete_path", arguments: "{}" }] },
    ],
    remainingRounds: 5,
    userText: "把文件删了",
    requestedTools: ["write_file"],
    authorName: "HiBot",
    participants: [{ id: "default", name: "HiBot" }],
  };
}

describe("回合断点", () => {
  it("往返不丢字段：上下文、剩余调用、剩余轮数都在", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create(input(session.id, message.id));

    const back = journal.get(created.id);
    expect(back).toBeDefined();
    expect(back?.toolName).toBe("delete_path");
    // 参数必须原样留着：续跑要重放校验，预览不够用
    expect(back?.arguments).toBe('{"path":"D:/w/a.txt"}');
    expect(back?.pendingCalls).toEqual([{ id: "call-2", name: "read_file", arguments: '{"path":"D:/w/b.txt"}' }]);
    expect(back?.chatMessages).toHaveLength(3);
    expect(back?.chatMessages[2]?.toolCalls?.[0]?.name).toBe("delete_path");
    expect(back?.remainingRounds).toBe(5);
    expect(back?.requestedTools).toEqual(["write_file"]);
    expect(back?.participants).toEqual([{ id: "default", name: "HiBot" }]);
    db.close();
  });

  it("单聊的 participants 存成 NULL，不是空数组——空数组会被误读成群聊", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create({ ...input(session.id, message.id), participants: null });
    expect(journal.get(created.id)?.participants).toBeNull();
    db.close();
  });

  it("按审批查：决定到达时只知道审批 id", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create(input(session.id, message.id, "ap-xyz"));
    expect(journal.getByApproval("ap-xyz")?.id).toBe(created.id);
    expect(journal.getByApproval("ap-nope")).toBeUndefined();
    db.close();
  });

  it("同一个审批只能有一个断点：第二条插入直接撞 UNIQUE 报错", () => {
    const { db, session, message, journal } = setup();
    journal.create(input(session.id, message.id, "ap-dup"));
    expect(() => journal.create(input(session.id, message.id, "ap-dup"))).toThrow();
    db.close();
  });

  it("按会话列断点，按创建顺序", () => {
    const { db, session, message, journal } = setup();
    const a = journal.create(input(session.id, message.id, "ap-a"));
    const b = journal.create(input(session.id, message.id, "ap-b"));
    expect(journal.listBySession(session.id).map((j) => j.id)).toEqual([a.id, b.id]);
    expect(journal.listBySession("other")).toEqual([]);
    db.close();
  });

  it("删除：按 id 与按审批两种都给布尔反馈", () => {
    const { db, session, message, journal } = setup();
    const a = journal.create(input(session.id, message.id, "ap-a"));
    expect(journal.deleteByApproval("ap-a")).toBe(true);
    expect(journal.deleteByApproval("ap-a")).toBe(false);
    expect(journal.get(a.id)).toBeUndefined();
    db.close();
  });

  it("会话被硬删时断点跟着走，不留孤儿", () => {
    const { db, session, message, journal } = setup();
    journal.create(input(session.id, message.id));
    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    expect(journal.listBySession(session.id)).toEqual([]);
    db.close();
  });

  it("JSON 列坏了要抛错并指出是哪一列，不能返回半条断点", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create(input(session.id, message.id));
    db.prepare("UPDATE turn_journal SET pending_calls = ? WHERE id = ?").run("{不是 JSON", created.id);
    expect(() => journal.get(created.id)).toThrow(/pending_calls/);
    db.close();
  });

  it("结构不对（缺字段）也拒绝解析：续跑不能靠猜", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create(input(session.id, message.id));
    db.prepare("UPDATE turn_journal SET chat_messages = ? WHERE id = ?").run('[{"role":"user"}]', created.id);
    expect(() => journal.get(created.id)).toThrow(/chat_messages/);
    db.close();
  });

  it("active skill snapshot round-trips id and tool allowlist", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create({
      ...input(session.id, message.id),
      activeSkill: { id: "weekly-report", tools: ["read_file", "write_file"] },
    });
    expect(journal.get(created.id)?.activeSkill).toEqual({
      id: "weekly-report",
      tools: ["read_file", "write_file"],
    });
    db.close();
  });

  it("legacy checkpoints have no active skill", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create(input(session.id, message.id));
    expect(journal.get(created.id)?.activeSkill).toBeUndefined();
    db.close();
  });

  it("rejects malformed active skill snapshots", () => {
    const { db, session, message, journal } = setup();
    const created = journal.create(input(session.id, message.id));
    db.prepare("UPDATE turn_journal SET active_skill = ? WHERE id = ?").run(
      '{"id":"weekly-report","tools":"read_file"}',
      created.id,
    );
    expect(() => journal.get(created.id)).toThrow(/active_skill/);
    db.close();
  });
});
