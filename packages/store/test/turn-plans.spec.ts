import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("attempt 字段往返：写入的 attemptId 能读回，没传时为 null", () => {
    const { db, session, message, turnPlans } = setup();
    const plan = turnPlans.create({
      sessionId: session.id,
      userMessageId: message.id,
      attemptId: "attempt-1",
      responderIds: ["default"],
    });
    expect(plan.attemptId).toBe("attempt-1");
    // 老库升级来的计划没有 attempt：读回 null，恢复流程照旧
    const legacy = turnPlans.create({ sessionId: session.id, userMessageId: message.id, responderIds: ["default"] });
    expect(legacy.attemptId).toBeNull();
    db.close();
  });

  it("两个 attempt 各 2 条委派：按 attempt 计数互不干扰", () => {
    const { db, session, message, turnPlans } = setup();
    const createDelegations = (attemptId: string): void => {
      turnPlans.create({
        sessionId: session.id,
        userMessageId: message.id,
        attemptId,
        responderIds: ["zhou"],
        delegationDepth: 1,
      });
      turnPlans.create({
        sessionId: session.id,
        userMessageId: message.id,
        attemptId,
        responderIds: ["li"],
        delegationDepth: 2,
      });
    };
    // 初始回复（depth 0）不算委派：上限只数 Bot→Bot 的交接
    turnPlans.create({ sessionId: session.id, userMessageId: message.id, attemptId: "attempt-1", responderIds: ["default"] });
    createDelegations("attempt-1");
    createDelegations("attempt-2");

    expect(turnPlans.countDelegatedForAttempt("attempt-1")).toBe(2);
    expect(turnPlans.countDelegatedForAttempt("attempt-2")).toBe(2);
    // 两个 attempt 同属一条用户消息：旧口径合计仍是 4，隔离不是靠换 userMessageId 做出来的
    expect(turnPlans.countDelegatedForUserMessage(message.id)).toBe(4);
    // 不存在的 attempt 不会数到别人头上
    expect(turnPlans.countDelegatedForAttempt("attempt-3")).toBe(0);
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

  it("0022 升级：旧库的计划保留，attempt_id 为 NULL，不占新 attempt 的额度", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-store-0022-"));
    const db = openDb(join(dir, "old.db"));
    const migrations = defaultMigrationsDir();
    // 造一个停在 0021 的库：只执行前 21 个迁移文件
    const files = readdirSync(migrations)
      .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
      .toSorted()
      .filter((f) => Number(f.slice(0, 4)) <= 21);
    expect(files).toHaveLength(21);
    for (const file of files) db.exec(readFileSync(join(migrations, file), "utf8"));
    db.exec("PRAGMA user_version = 21");

    db.prepare(
      "INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES ('s-old', 'legacy-bot', '老对话', 1000, 1000)",
    ).run();
    db.prepare(
      "INSERT INTO turn_plans (id, session_id, user_message_id, responder_ids, completed_ids, status, delegation_depth, created_at, updated_at) VALUES ('plan-old', 's-old', 'm-old', ?, '[]', 'running', 1, 1000, 1000)",
    ).run(JSON.stringify(["legacy-bot"]));

    migrate(db, migrations);

    const turnPlans = createTurnPlansRepo(db);
    expect(turnPlans.get("plan-old")?.attemptId).toBeNull();
    expect(turnPlans.get("plan-old")?.delegationDepth).toBe(1);
    // 旧计划没有 attempt：新 attempt 的计数是 0，不会被它占掉额度
    expect(turnPlans.countDelegatedForAttempt("fresh-attempt")).toBe(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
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
