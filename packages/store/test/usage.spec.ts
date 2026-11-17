import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir, migrate } from "../src/index.js";
import { createSessionsRepo } from "../src/sessions.js";
import { createUsageRepo, type UsageEventRow } from "../src/usage.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const session = createSessionsRepo(db).create({ agentId: "default" });
  const usage = createUsageRepo(db);
  return { db, session, usage };
}

/** 把 created_at 钉死：按时间窗口筛选用例不该依赖两次 insert 之间的毫秒差 */
function age(db: Db, row: UsageEventRow, createdAt: number): void {
  db.prepare("UPDATE usage_events SET created_at = ? WHERE id = ?").run(createdAt, row.id);
}

const sample = (overrides: Partial<Parameters<ReturnType<typeof createUsageRepo>["record"]>[0]> = {}) => ({
  sessionId: "",
  agentId: "agent-1",
  providerId: "mock",
  model: "gpt-4o-mini",
  promptTokens: 100,
  completionTokens: 40,
  ...overrides,
});

describe("用量台账", () => {
  it("记一条用量：total 由输入加输出算出来，字段原样读回", () => {
    const { db, session, usage } = setup();
    const row = usage.record(sample({ sessionId: session.id, taskId: "task-9" }));

    const back = usage.get(row.id);
    expect(back).toBeDefined();
    expect(back?.sessionId).toBe(session.id);
    expect(back?.agentId).toBe("agent-1");
    expect(back?.providerId).toBe("mock");
    expect(back?.model).toBe("gpt-4o-mini");
    expect(back?.promptTokens).toBe(100);
    expect(back?.completionTokens).toBe(40);
    // 冗余总量：汇总时省一次加法
    expect(back?.totalTokens).toBe(140);
    expect(back?.taskId).toBe("task-9");
    expect(back?.createdAt).toBeGreaterThan(0);
    db.close();
  });

  it("没作者 / 没任务时存 NULL，而不是空字符串", () => {
    const { db, session, usage } = setup();
    const row = usage.record(sample({ sessionId: session.id, agentId: null, providerId: null }));
    expect(row.agentId).toBeNull();
    expect(row.providerId).toBeNull();
    expect(row.taskId).toBeNull();
    db.close();
  });

  it("负数与 NaN 一律按 0 落库，不让坏值把整条用量写丢", () => {
    const { db, session, usage } = setup();
    const row = usage.record(
      sample({ sessionId: session.id, promptTokens: -5, completionTokens: Number.NaN }),
    );
    // node:sqlite 绑定 NaN 会直接抛；夹在入口这里，坏值只影响它自己那两位数字
    expect(row.promptTokens).toBe(0);
    expect(row.completionTokens).toBe(0);
    expect(row.totalTokens).toBe(0);
    expect(usage.get(row.id)).toBeDefined();
    db.close();
  });

  it("时间窗按闭区间筛选，并按时间升序返回", () => {
    const { db, session, usage } = setup();
    const early = usage.record(sample({ sessionId: session.id }));
    const middle = usage.record(sample({ sessionId: session.id }));
    const late = usage.record(sample({ sessionId: session.id }));
    age(db, early, 1_000);
    age(db, middle, 2_000);
    age(db, late, 3_000);

    expect(usage.list().map((r) => r.id)).toEqual([early.id, middle.id, late.id]);
    // 边界值算在窗口内：界面的"今天"就是从零点开始的闭区间
    expect(usage.list({ from: 2_000, to: 3_000 }).map((r) => r.id)).toEqual([middle.id, late.id]);
    expect(usage.list({ from: 3_001 })).toEqual([]);
    db.close();
  });

  it("按任务查：只回这个任务名下的用量", () => {
    const { db, session, usage } = setup();
    const owned = usage.record(sample({ sessionId: session.id, taskId: "task-1" }));
    usage.record(sample({ sessionId: session.id, taskId: "task-2" }));
    usage.record(sample({ sessionId: session.id }));

    expect(usage.listByTask("task-1").map((r) => r.id)).toEqual([owned.id]);
    expect(usage.listByTask("task-none")).toEqual([]);
    db.close();
  });

  it("会话被硬删时用量随之清掉，不留孤儿行", () => {
    const { db, session, usage } = setup();
    usage.record(sample({ sessionId: session.id }));
    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    expect(usage.list()).toEqual([]);
    db.close();
  });

  it("0015 迁移可以重复执行（表与索引都带 IF NOT EXISTS）", () => {
    const { db } = setup();
    const sql = readFileSync(join(defaultMigrationsDir(), "0015_usage.sql"), "utf8");
    // 迁移器靠 user_version 保证只跑一次；这里验的是文件本身幂等——
    // 手工补跑一次不该把已有数据的库炸掉
    expect(() => db.exec(sql)).not.toThrow();
    expect(() => db.exec(sql)).not.toThrow();
    db.close();
  });
});
