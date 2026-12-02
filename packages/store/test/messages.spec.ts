import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UpdateCompactionRequest, parseCompactionPayload } from "@hibot/protocol";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { createMessagesRepo } from "../src/messages.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";
import { createTurnPlansRepo } from "../src/turn-plans.js";

/**
 * 启动修补要用的两件事：捞残留、改片段。
 *
 * 用真实临时库（不是内存库）：真实宿主的残留来自"进程被杀"，那些行是上一次进程写进
 * 文件的——内存库会把这件事假装得比实际更容易。
 */
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "hibot-store-messages-"));
  const db = openDb(join(dir, "hibot.db"));
  migrate(db, defaultMigrationsDir());
  const sessions = createSessionsRepo(db);
  const messages = createMessagesRepo(db);
  const agentId = "agent-1";
  const session = sessions.create({ agentId, title: "崩溃现场" });
  return { db, messages, sessions, sessionId: session.id };
}

describe("listStuckToolParts", () => {
  it("只捞未完成消息里说自己在跑的工具卡", () => {
    const { db, messages, sessionId } = freshDb();
    const done = messages.append({ sessionId, role: "assistant" }).message;
    messages.appendPart({ messageId: done.id, kind: "tool_call", content: JSON.stringify({ toolName: "read_file", status: "running" }) });
    messages.markCompleted(done.id);

    const live = messages.append({ sessionId, role: "assistant" }).message;
    const stuckPart = messages.appendPart({
      messageId: live.id,
      kind: "tool_call",
      content: JSON.stringify({ toolName: "run_command", argsPreview: "{}", status: "running" }),
    });
    // 同一轮里已经跑完的卡不该被当成残留
    messages.appendPart({ messageId: live.id, kind: "tool_call", content: JSON.stringify({ toolName: "read_file", status: "ok" }) });
    // 正文片段也不是工具卡
    messages.appendPart({ messageId: live.id, kind: "text", content: "running 这个词出现在正文里不算" });

    const stuck = messages.listStuckToolParts();
    expect(stuck.map((p) => p.id)).toEqual([stuckPart.id]);
    expect(stuck[0]?.messageId).toBe(live.id);
    expect(stuck[0]?.sessionId).toBe(sessionId);
    db.close();
  });

  it("已经收尾的回复不会被翻出来：completed_at 一落，里面的卡都算定了", () => {
    const { db, messages, sessionId } = freshDb();
    const message = messages.append({ sessionId, role: "assistant" }).message;
    messages.appendPart({ messageId: message.id, kind: "tool_call", content: JSON.stringify({ toolName: "run_command", status: "running" }) });
    expect(messages.listStuckToolParts()).toHaveLength(1);
    messages.markCompleted(message.id);
    expect(messages.listStuckToolParts()).toEqual([]);
    db.close();
  });

  it("修补写回的就是界面读的那一列：改完之后卡片状态变成失败", () => {
    const { db, messages, sessionId } = freshDb();
    const message = messages.append({ sessionId, role: "assistant" }).message;
    const part = messages.appendPart({
      messageId: message.id,
      kind: "tool_call",
      content: JSON.stringify({ toolName: "write_file", argsPreview: '{"path":"a.md"}', status: "running" }),
    });
    messages.setPartContent(part.id, JSON.stringify({ toolName: "write_file", argsPreview: '{"path":"a.md"}', status: "error", summary: "中断" }));

    const reloaded = messages.get(message.id);
    const card = JSON.parse(reloaded?.parts[0]?.content ?? "{}") as { status?: string; argsPreview?: string };
    expect(card.status).toBe("error");
    // 参数预览要留着：用户得看得出是哪一次调用没跑完
    expect(card.argsPreview).toBe('{"path":"a.md"}');
    expect(messages.listStuckToolParts()).toEqual([]);
    db.close();
  });
});

function compactions() {
    const db = openDb(":memory:");
    migrate(db, defaultMigrationsDir());
    const sessionId = createSessionsRepo(db).create({ agentId: "agent-1" }).id;
    const messages = createMessagesRepo(db);
    const append = (content: string) => {
      const { message } = messages.append({ sessionId, role: "assistant" });
      return messages.appendPart({ messageId: message.id, kind: "compaction", content });
    };
    return { db, sessionId, messages, append };
}

describe("生效中的压缩摘要", () => {
  it("按会话和历史截止取最新生效摘要，忽略已并入及无效片段", () => {
    const { db, sessionId, messages, append } = compactions();
    const first = append(JSON.stringify({ summary: "旧摘要", foldedCount: 2 }));
    const latest = append(JSON.stringify({ summary: "新摘要", foldedCount: 4 }));
    append(JSON.stringify({ summary: "已并入摘要", foldedCount: 3, superseded: true }));
    append("{");
    expect(messages.latestActiveCompaction(sessionId)?.id).toBe(latest.id);
    expect(messages.latestActiveCompaction(sessionId, 1)?.id).toBe(first.id);
    expect(messages.latestActiveCompaction("other-session")).toBeNull();
    expect(messages.getPartBySession("other-session", first.id)).toBeNull();
    db.close();
  });

  it("读出生效摘要的覆盖区间，并兼容旧摘要的未知区间", () => {
    const { db, sessionId, messages, append } = compactions();
    append(JSON.stringify({ summary: "旧摘要", foldedCount: 2 }));
    expect(messages.latestActiveCompaction(sessionId)?.payload).toMatchObject({
      level: 1, coversFromSeq: 0, coversToSeq: 0,
    });
    append(JSON.stringify({ summary: "新摘要", foldedCount: 2, level: 2, coversFromSeq: 1, coversToSeq: 2 }));
    expect(messages.latestActiveCompaction(sessionId)?.payload).toMatchObject({
      level: 2, coversFromSeq: 1, coversToSeq: 2,
    });
    db.close();
  });

  it("拒绝用过期摘要替换，成功时标记所有旧摘要并保留片段", () => {
    const { db, sessionId, messages, append } = compactions();
    const old = append(JSON.stringify({ summary: "旧摘要", foldedCount: 2 }));
    const latest = append(JSON.stringify({ summary: "原摘要", foldedCount: 4 }));
    const { message } = messages.append({ sessionId, role: "assistant" });
    const expected = messages.latestActiveCompaction(sessionId);
    const payload = { summary: "合并摘要", foldedCount: 6, level: 2, coversFromSeq: 1, coversToSeq: 2 };
    const edit = JSON.stringify({ summary: "手改摘要", foldedCount: 4, edited: true });
    expect(messages.setCompactionContent(latest.id, latest.content, edit)).toBe(true);
    expect(messages.replaceCompaction({ sessionId, messageId: message.id, payload, expected })).toBeNull();
    expect(messages.get(message.id)?.parts).toEqual([]);
    const replacement = messages.replaceCompaction({
      sessionId, messageId: message.id, payload, expected: messages.latestActiveCompaction(sessionId),
    });
    expect(replacement).not.toBeNull();
    expect(messages.latestActiveCompaction(sessionId)?.id).toBe(replacement?.part.id);
    expect(new Set(replacement?.superseded.map((part) => part.id))).toEqual(new Set([old.id, latest.id]));
    for (const part of [old, latest]) {
      const stored = messages.getPartBySession(sessionId, part.id);
      expect(stored?.id).toBe(part.id);
      expect(parseCompactionPayload(stored?.content ?? "")).toMatchObject({ superseded: true });
      expect(replacement?.superseded.find((updated) => updated.id === part.id)).toEqual(stored);
    }
    db.close();
  });

  it("按 UTF-8 字节检查编辑上限并保留正文空白", () => {
    expect(UpdateCompactionRequest.safeParse({ summary: " \n " }).success).toBe(false);
    const summary = ` ${"字".repeat(2730)} `;
    expect(UpdateCompactionRequest.parse({ summary }).summary).toBe(summary);
    expect(UpdateCompactionRequest.safeParse({ summary: `${summary}a` }).success).toBe(false);
  });
});

describe("委派列", () => {
  it("append 的委派字段能读回来，普通消息是 null", () => {
    const { db, messages, sessionId } = freshDb();
    const plain = messages.append({ sessionId, role: "assistant" }).message;
    expect(plain.delegatedByAgentId).toBeNull();
    expect(plain.delegationReason).toBeNull();

    const delegated = messages.append({
      sessionId,
      role: "assistant",
      authorAgentId: "a",
      delegatedByAgentId: "b",
      delegationReason: "@小周 帮我审",
    }).message;
    const back = messages.get(delegated.id);
    expect(back?.delegatedByAgentId).toBe("b");
    expect(back?.delegationReason).toBe("@小周 帮我审");
    expect(
      messages.listBySessionPage(sessionId, { limit: 10 }).messages.map((m) => m.delegatedByAgentId),
    ).toEqual([null, "b"]);
    expect(messages.latestSeq(sessionId)).toBe(2);
    db.close();
  });

  it("0020 升级：旧库的消息与回合计划不丢，新列取默认值", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-store-0020-"));
    const db = openDb(join(dir, "old.db"));
    const migrations = defaultMigrationsDir();
    // 造一个停在 0019 的库：只执行前 19 个迁移文件
    const files = readdirSync(migrations)
      .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
      .toSorted()
      .filter((f) => Number(f.slice(0, 4)) <= 19);
    expect(files).toHaveLength(19);
    for (const file of files) db.exec(readFileSync(join(migrations, file), "utf8"));
    db.exec("PRAGMA user_version = 19");

    db.prepare(
      "INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES ('old', 'legacy-bot', '老对话', 1000, 1000)",
    ).run();
    db.prepare(
      "INSERT INTO messages (id, session_id, role, seq, client_message_id, created_at) VALUES ('m-old', 'old', 'assistant', 1, NULL, 1000)",
    ).run();
    db.prepare(
      "INSERT INTO turn_plans (id, session_id, user_message_id, responder_ids, completed_ids, status, created_at, updated_at) VALUES ('plan-old', 'old', 'm-old', ?, '[]', 'running', 1000, 1000)",
    ).run(JSON.stringify(["legacy-bot"]));

    migrate(db, migrations);

    const messages = createMessagesRepo(db);
    expect(messages.get("m-old")?.delegationReason).toBeNull();
    expect(messages.get("m-old")?.delegatedByAgentId).toBeNull();
    expect(messages.listBySession("old")).toHaveLength(1);
    const turnPlans = createTurnPlansRepo(db);
    expect(turnPlans.get("plan-old")?.delegationDepth).toBe(0);
    expect(turnPlans.get("plan-old")?.delegatedByAgentId).toBeNull();
    expect(turnPlans.get("plan-old")?.delegationSourceSeq).toBeNull();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("被引用的附件片段", () => {
  it("只回 attachment 片段的原文，且最近的在前；别的 kind 不算", () => {
    const { messages, sessionId } = freshDb();
    const msg = messages.append({ sessionId, role: "assistant" }).message;
    messages.appendPart({ messageId: msg.id, kind: "text", content: "正文不算" });
    messages.appendPart({
      messageId: msg.id,
      kind: "attachment",
      content: JSON.stringify({ kind: "image", url: "/v1/blobs/" + "a".repeat(64) }),
    });
    messages.appendPart({
      messageId: msg.id,
      kind: "attachment",
      content: JSON.stringify({ kind: "image", url: "/v1/blobs/" + "b".repeat(64) }),
    });

    const contents = messages.listAttachmentContents();
    expect(contents).toHaveLength(2);
    // 最近的在前（倒序）：清理那边会拿它算"还引用着哪些"，顺序不影响结果，但别漂
    expect(contents[0]).toContain("b".repeat(64));
    expect(contents.join("")).not.toContain("正文不算");
  });

  it("limit 生效：宁可少算最近的那几张，也不会误删", () => {
    const { messages, sessionId } = freshDb();
    const msg = messages.append({ sessionId, role: "assistant" }).message;
    for (const ch of ["c", "d", "e"]) {
      messages.appendPart({
        messageId: msg.id,
        kind: "attachment",
        content: JSON.stringify({ kind: "image", url: "/v1/blobs/" + ch.repeat(64) }),
      });
    }
    expect(messages.listAttachmentContents(2)).toHaveLength(2);
  });
});
