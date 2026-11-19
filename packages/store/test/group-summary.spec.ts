import { describe, expect, it } from "vitest";
import { createGroupSummariesRepo } from "../src/group-summary.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSessionsRepo } from "../src/sessions.js";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";

function setup() {
  const db: Db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const sessions = createSessionsRepo(db);
  const session = sessions.create({ agentId: "default", participantIds: ["zhou"] });
  const messages = createMessagesRepo(db);
  const summaries = createGroupSummariesRepo(db);
  return { db, sessions, session, messages, summaries };
}

const rowCount = (db: Db): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM group_summaries").get() as { n: number }).n;

describe("群聊摘要：一个会话只留最新一份", () => {
  it("重复生成是覆盖同一行，不是追加", () => {
    const { db, session, summaries } = setup();
    expect(summaries.get(session.id)).toBeNull();

    const first = summaries.save({
      sessionId: session.id,
      model: "mock-model",
      coveredSeq: 4,
      points: ["周五交周报"],
      text: "这个群在定周报。",
    });
    expect(first).toMatchObject({ sessionId: session.id, coveredSeq: 4, text: "这个群在定周报。" });

    const second = summaries.save({
      sessionId: session.id,
      model: "mock-model",
      coveredSeq: 9,
      points: ["周五交周报", "补测试"],
      text: "这个群定了周报和测试。",
    });
    // upsert 命中同一行：id 不变，内容全换成新的
    expect(second.id).toBe(first.id);
    expect(rowCount(db)).toBe(1);
    expect(summaries.get(session.id)).toMatchObject({
      coveredSeq: 9,
      points: ["周五交周报", "补测试"],
      text: "这个群定了周报和测试。",
    });
    db.close();
  });

  it("要点原样读出；空数组也能存（降级生成的摘要就是没有要点）", () => {
    const { db, session, summaries } = setup();
    summaries.save({ sessionId: session.id, model: "m", coveredSeq: 1, points: [], text: "只有一句话" });
    expect(summaries.get(session.id)?.points).toEqual([]);

    summaries.save({
      sessionId: session.id,
      model: "m",
      coveredSeq: 1,
      points: [" 前后有空格 ", "", "第二条"],
      text: "x",
    });
    // 空白要点是噪音：读出来时就被丢掉，界面上不会出现一个空圆点
    expect(summaries.get(session.id)?.points).toEqual(["前后有空格", "第二条"]);
    db.close();
  });

  it("坏 JSON 退回空要点，不抛", () => {
    const { db, session, summaries } = setup();
    summaries.save({ sessionId: session.id, model: "m", coveredSeq: 1, points: ["a"], text: "x" });
    db.prepare("UPDATE group_summaries SET points = ? WHERE session_id = ?").run("{坏的", session.id);
    expect(summaries.get(session.id)?.points).toEqual([]);
    db.close();
  });

  it("coveredSeq 之后剩几条：0 表示已经覆盖到最新", () => {
    const { db, session, messages, summaries } = setup();
    const append = (role: "user" | "assistant") =>
      messages.append({ sessionId: session.id, role }).message;

    append("user"); // 1
    const upto = append("assistant"); // 2
    append("user"); // 3

    summaries.save({ sessionId: session.id, model: "m", coveredSeq: upto.seq, points: [], text: "x" });
    expect(summaries.messagesAfter(session.id, upto.seq)).toBe(1);

    summaries.save({ sessionId: session.id, model: "m", coveredSeq: 3, points: [], text: "x" });
    expect(summaries.messagesAfter(session.id, 3)).toBe(0);

    // 别把别的会话的消息算进来
    const other = createSessionsRepo(db).create({ agentId: "default" });
    messages.append({ sessionId: other.id, role: "user" });
    expect(summaries.messagesAfter(session.id, 3)).toBe(0);
    db.close();
  });

  it("会话被删掉时摘要跟着走（外键级联，不留孤儿行）", () => {
    const { db, session, summaries } = setup();
    summaries.save({ sessionId: session.id, model: "m", coveredSeq: 1, points: [], text: "x" });
    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    expect(summaries.get(session.id)).toBeNull();
    expect(rowCount(db)).toBe(0);
    db.close();
  });
});
