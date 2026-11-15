import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";
import { createMessagesRepo } from "../src/messages.js";
import { createApprovalsRepo } from "../src/approvals.js";

const MIGRATIONS = resolve(__dirname, "../migrations");

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hibot-group-"));
  db = openDb(join(dir, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("群聊：参与者", () => {
  it("建群时主 Bot 一定在里面，重复的参与者只留一份", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({
      agentId: "a",
      participantIds: ["b", "c", "b"],
    });
    // 主 Bot 排第一：群聊里"谁先说"要稳定，否则每次看到的顺序都不一样
    expect(sessions.participants(group.id)).toEqual(["a", "b", "c"]);
  });

  it("单聊就是只有自己的参与者列表", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const solo = sessions.create({ agentId: "a" });
    expect(sessions.participants(solo.id)).toEqual(["a"]);
  });

  it("按 Bot 列表时，我主聊的和参与的群都算", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });
    const solo = sessions.create({ agentId: "b" });

    expect(sessions.list("a").map((s) => s.id)).toContain(group.id);
    // B 是这个群的参与者：回到 B 的对话列表，它得在那儿
    expect(sessions.list("b").map((s) => s.id)).toEqual(expect.arrayContaining([group.id, solo.id]));
    // 没参与的人看不到
    expect(sessions.list("c")).toHaveLength(0);
  });

  it("软删群聊后列表里没有它，但参与者行留着（证据不丢）", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    expect(sessions.archive(group.id)).toBe(true);
    expect(sessions.list("a")).toHaveLength(0);
    expect(sessions.list("b")).toHaveLength(0);
    expect(sessions.participants(group.id)).toEqual(["a", "b"]);
    // 重复归档返回 false，路由据此回 404
    expect(sessions.archive(group.id)).toBe(false);
  });
});

describe("群聊：加人与退群", () => {
  it("加人后出现在参与者列表里，主 Bot 仍然排第一", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    expect(sessions.addParticipant(group.id, "c")).toBe(true);
    expect(sessions.participants(group.id)).toEqual(["a", "b", "c"]);
  });

  it("重复加同一个人返回 false，也不会多插一行", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    expect(sessions.addParticipant(group.id, "b")).toBe(false);
    expect(sessions.participants(group.id)).toEqual(["a", "b"]);
    // 直接数行数：participants 的排序看不出重复，行数能
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM session_participants WHERE session_id = ?")
      .get(group.id) as { n: number };
    expect(row.n).toBe(2);
  });

  it("退群返回 true，群里不再有它，但历史消息连署名都留着", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });
    const reply = messages.append({ sessionId: group.id, role: "assistant", authorAgentId: "b" }).message;
    messages.appendPart({ messageId: reply.id, kind: "text", content: "我先说" });

    expect(sessions.removeParticipant(group.id, "b")).toBe(true);
    expect(sessions.participants(group.id)).toEqual(["a"]);

    // 退群不是撤回发言：它说过的话和"这是它说的"都得留着
    const kept = messages.listBySession(group.id);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.authorAgentId).toBe("b");
  });

  it("退主 Bot 返回 false，参与者列表原样不动", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    expect(sessions.removeParticipant(group.id, "a")).toBe(false);
    expect(sessions.participants(group.id)).toEqual(["a", "b"]);
  });

  it("退一个不在群里的人返回 false", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    expect(sessions.removeParticipant(group.id, "c")).toBe(false);
    expect(sessions.participants(group.id)).toEqual(["a", "b"]);
  });

  it("加人后，新人在自己的对话列表里能看到这个群", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });
    expect(sessions.list("c")).toHaveLength(0);

    expect(sessions.addParticipant(group.id, "c")).toBe(true);
    // 看不到自己参与的群，等于进群后也翻不到它，只能靠别人贴链接
    expect(sessions.list("c").map((s) => s.id)).toContain(group.id);
  });
});

describe("群聊：消息作者", () => {
  it("assistant 消息记得住是哪只 Bot 说的，用户消息为 null", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    const user = messages.append({ sessionId: group.id, role: "user", clientMessageId: "c1" }).message;
    messages.appendPart({ messageId: user.id, kind: "text", content: "香蕉在哪" });
    const reply = messages.append({ sessionId: group.id, role: "assistant", authorAgentId: "b" }).message;
    messages.appendPart({ messageId: reply.id, kind: "text", content: "在冰箱第二层" });

    const list = messages.listBySession(group.id);
    expect(list.find((m) => m.id === reply.id)?.authorAgentId).toBe("b");
    expect(list.find((m) => m.id === user.id)?.authorAgentId).toBeNull();

    // 搜索命中也要带作者：群聊里"这句话是谁说的"和内容一样重要
    const hits = messages.search({ agentId: "b", query: "香蕉", limit: 10 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.authorAgentId).toBeNull(); // 命中的是用户那句
    const replyHits = messages.search({ agentId: "b", query: "冰箱", limit: 10 });
    expect(replyHits[0]?.authorAgentId).toBe("b");
  });

  it("参与者能在群里搜到消息，不相干的人搜不到", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });
    const message = messages.append({ sessionId: group.id, role: "user", clientMessageId: "c1" }).message;
    messages.appendPart({ messageId: message.id, kind: "text", content: "客户要的是蓝色" });

    expect(messages.search({ agentId: "b", query: "蓝色", limit: 10 })).toHaveLength(1);
    expect(messages.search({ agentId: "c", query: "蓝色", limit: 10 })).toHaveLength(0);
  });
});

describe("群聊：审批归属", () => {
  it("审批记得住是哪只 Bot 想干的", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const approvals = createApprovalsRepo(db);
    const group = sessions.create({ agentId: "a", participantIds: ["b"] });

    const approval = approvals.create({
      sessionId: group.id,
      agentId: "b",
      toolName: "delete_path",
      description: "删除 x.txt",
      reason: "会删掉文件",
      argsPreview: '{"path":"x.txt"}',
      argsRaw: '{"path":"x.txt"}',
      fingerprint: "fp-1",
      grantScope: null,
      ttlMs: 60_000,
    });

    expect(approvals.get(approval.id)?.agentId).toBe("b");
    expect(approvals.listPendingAll()[0]?.agentId).toBe("b");
    expect(approvals.listPending(group.id)[0]?.agentId).toBe("b");
  });
});

describe("群聊：迁移回填", () => {
  it("老库升级后，每个旧会话都有参与者，旧消息作者为 null", () => {
    // 造一个停在 0006 的库：只执行前 6 个迁移文件
    const files = readdirSync(MIGRATIONS)
      .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
      .toSorted()
      .filter((f) => Number(f.slice(0, 4)) <= 6);
    expect(files).toHaveLength(6);
    for (const file of files) {
      db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
    }
    db.exec("PRAGMA user_version = 6");

    // 迁移 0001 没有外键，agent_id 可以指向一个历史值
    db.prepare(
      "INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES ('old', 'legacy-bot', '老对话', 1000, 1000)",
    ).run();
    db.prepare(
      "INSERT INTO messages (id, session_id, role, seq, client_message_id, created_at) VALUES ('m-old', 'old', 'assistant', 1, NULL, 1000)",
    ).run();
    db.prepare(
      "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES ('p-old', 'm-old', 'text', 1, '旧回复', 1000)",
    ).run();

    migrate(db, MIGRATIONS);

    const sessions = createSessionsRepo(db);
    expect(sessions.participants("old")).toEqual(["legacy-bot"]);
    const messages = createMessagesRepo(db);
    expect(messages.listBySession("old")[0]?.authorAgentId).toBeNull();
  });
});
