import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { createMessagesRepo } from "../src/messages.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";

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
