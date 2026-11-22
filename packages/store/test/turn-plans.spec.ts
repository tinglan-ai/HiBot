import { describe, expect, it } from "vitest";
import { createTurnPlansRepo } from "../src/turn-plans.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSessionsRepo } from "../src/sessions.js";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";

function setup() {
  const db: Db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const session = createSessionsRepo(db).create({ agentId: "default" });
  const message = createMessagesRepo(db)
    .append({ sessionId: session.id, role: "user", clientMessageId: "m-1" }).message;
  const turnPlans = createTurnPlansRepo(db);
  return { db, session, message, turnPlans };
}

describe("群聊回合计划", () => {
  it("完成名单按参与者累计，全部到齐才 done", () => {
    const { db, session, message, turnPlans } = setup();
    const plan = turnPlans.create({
      sessionId: session.id,
      userMessageId: message.id,
      responderIds: ["default", "zhou"],
    });
    expect(plan.status).toBe("running");
    expect(plan.completedIds).toEqual([]);
    expect(turnPlans.listRunning().map((p) => p.id)).toEqual([plan.id]);

    // 同一只完成两次不重复计入
    turnPlans.markCompleted(plan.id, "default");
    expect(turnPlans.markCompleted(plan.id, "default")?.completedIds).toEqual(["default"]);

    const done = turnPlans.markCompleted(plan.id, "zhou");
    expect(done?.status).toBe("done");
    expect(done?.completedIds).toEqual(["default", "zhou"]);
    // 结束的计划不再进入启动扫描
    expect(turnPlans.listRunning()).toHaveLength(0);
    db.close();
  });

  it("失败后标 failed：不再进 running 扫描，也不会被后续完成覆盖回 done", () => {
    const { db, session, message, turnPlans } = setup();
    const plan = turnPlans.create({
      sessionId: session.id,
      userMessageId: message.id,
      responderIds: ["default", "zhou"],
    });
    turnPlans.markFailed(plan.id);
    expect(turnPlans.get(plan.id)?.status).toBe("failed");
    expect(turnPlans.listRunning()).toHaveLength(0);

    // 失败是终态：迟到的完成回调不能把它变回 done（那会让重启重跑整个计划）
    expect(turnPlans.markCompleted(plan.id, "default")?.status).toBe("failed");
    db.close();
  });

  it("委派字段往返：深度、来源、原因、来源 seq 都能读回来", () => {
    const { db, session, message, turnPlans } = setup();
    const plan = turnPlans.create({
      sessionId: session.id,
      userMessageId: message.id,
      responderIds: ["zhou"],
      delegationDepth: 1,
      delegatedByAgentId: "default",
      delegationReason: "@小周 帮我审一下",
      delegationSourceSeq: 7,
    });
    expect(plan.delegationDepth).toBe(1);
    expect(plan.delegatedByAgentId).toBe("default");
    expect(plan.delegationReason).toBe("@小周 帮我审一下");
    expect(plan.delegationSourceSeq).toBe(7);
    // 普通回合的默认值：0 / null，不要让恢复把每一轮都当成委派
    const normal = turnPlans.create({ sessionId: session.id, userMessageId: message.id, responderIds: ["default"] });
    expect(normal.delegationDepth).toBe(0);
    expect(normal.delegatedByAgentId).toBeNull();
    expect(normal.delegationSourceSeq).toBeNull();
    db.close();
  });

  it("委派计数只数 delegation_depth > 0，并按用户消息隔离", () => {
    const { db, session, message, turnPlans } = setup();
    const other = createMessagesRepo(db).append({ sessionId: session.id, role: "user" }).message;
    expect(turnPlans.countDelegatedForUserMessage(message.id)).toBe(0);

    // 初始回复（depth 0）不算委派：单轮 2 次的上限只数 Bot→Bot 的交接
    turnPlans.create({ sessionId: session.id, userMessageId: message.id, responderIds: ["default"] });
    turnPlans.create({
      sessionId: session.id,
      userMessageId: message.id,
      responderIds: ["zhou"],
      delegationDepth: 1,
    });
    turnPlans.create({
      sessionId: session.id,
      userMessageId: message.id,
      responderIds: ["li"],
      delegationDepth: 2,
    });
    // 另一条用户消息的委派不该混进来
    turnPlans.create({
      sessionId: session.id,
      userMessageId: other.id,
      responderIds: ["li"],
      delegationDepth: 1,
    });

    expect(turnPlans.countDelegatedForUserMessage(message.id)).toBe(2);
    expect(turnPlans.countDelegatedForUserMessage(other.id)).toBe(1);
    db.close();
  });

  it("按 id 取消息带着 text 片段：恢复要读回用户原话", () => {
    const { db, session, message } = setup();
    const messages = createMessagesRepo(db);
    messages.appendPart({ messageId: message.id, kind: "text", content: "大家各自报一下" });
    const back = messages.get(message.id);
    expect(back?.role).toBe("user");
    expect(back?.parts.filter((p) => p.kind === "text").map((p) => p.content)).toEqual(["大家各自报一下"]);
    expect(messages.get("missing")).toBeNull();
    expect(session.id).toBeTruthy();
    db.close();
  });
});
