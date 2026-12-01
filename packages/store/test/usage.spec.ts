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
  it("最近三次 input_tokens 按倒序返回，供压缩中位数估算", () => {
    const { db, session, usage } = setup();
    const first = usage.record(sample({ sessionId: session.id, promptTokens: 900 }));
    const second = usage.record(sample({ sessionId: session.id, promptTokens: 2_000 }));
    const third = usage.record(sample({ sessionId: session.id, promptTokens: 1_100 }));
    age(db, first, 1_000);
    age(db, second, 2_000);
    age(db, third, 3_000);
    expect(usage.recentInputTokens(session.id, 3)).toEqual([1_100, 2_000, 900]);
    db.close();
  });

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

  it("按网关 × 模型分组：各算各的合计与请求数，没记网关的历史行给 null 而不是编一个 id", () => {
    const { db, session, usage } = setup();
    const base = { sessionId: session.id, agentId: "default" };
    usage.record({ ...base, providerId: "p-expensive", model: "gpt-4o", promptTokens: 100, completionTokens: 50 });
    usage.record({ ...base, providerId: "p-expensive", model: "gpt-4o", promptTokens: 40, completionTokens: 10 });
    usage.record({ ...base, providerId: "p-cheap", model: "gpt-4o-mini", promptTokens: 300, completionTokens: 0 });
    // 同一个网关被 Bot 覆盖过模型：两档单价混在一批里，必须分成两组，不能合成一个"代表价"
    usage.record({ ...base, providerId: "p-cheap", model: "my-own-model", promptTokens: 7, completionTokens: 3 });
    // 早期没有 provider_id 的行
    usage.record({ ...base, providerId: null, model: "gpt-4o", promptTokens: 5, completionTokens: 5 });

    const groups = usage.groupByProvider();
    const byKey = new Map(groups.map((g) => [`${g.providerId ?? "<none>"}|${g.model}`, g]));
    expect(byKey.size).toBe(4);
    expect(byKey.get("p-expensive|gpt-4o")).toEqual({
      providerId: "p-expensive",
      model: "gpt-4o",
      promptTokens: 140,
      completionTokens: 60,
      requests: 2,
    });
    expect(byKey.get("p-cheap|gpt-4o-mini")?.promptTokens).toBe(300);
    expect(byKey.get("p-cheap|my-own-model")).toEqual({
      providerId: "p-cheap",
      model: "my-own-model",
      promptTokens: 7,
      completionTokens: 3,
      requests: 1,
    });
    // 历史行原样给 null：界面上显示"未记录网关"，而不是一个看起来像网关的假 id
    expect(byKey.get("<none>|gpt-4o")?.providerId).toBeNull();
    // 请求多的排在前面：一样的数时界面不该靠运气排
    expect(groups[0]?.requests).toBe(2);
    db.close();
  });

  it("按网关分组与明细用同一个过滤口径（时间窗 / 任务），总量对得上", () => {
    const { db, session, usage } = setup();
    const base = { sessionId: session.id, agentId: "default", model: "gpt-4o-mini" };
    const early = usage.record({ ...base, providerId: "p-early", promptTokens: 100, completionTokens: 0 });
    const late = usage.record({ ...base, providerId: "p-late", promptTokens: 200, completionTokens: 0, taskId: "t-1" });
    age(db, early, 1_000);
    age(db, late, 3_000);

    expect(usage.groupByProvider({ from: 2_000 }).map((g) => g.providerId)).toEqual(["p-late"]);
    expect(usage.groupByProvider({ taskId: "t-1" }).map((g) => g.providerId)).toEqual(["p-late"]);
    // 不传过滤 = 全部：与 list() 的总量必须一致，两张表不许各算各的
    expect(usage.groupByProvider().reduce((sum, g) => sum + g.promptTokens + g.completionTokens, 0)).toBe(
      usage.list().reduce((sum, row) => sum + row.totalTokens, 0),
    );
    // 查不到就是空数组，不是 undefined，也不是一条 0 行
    expect(usage.groupByProvider({ taskId: "nope" })).toEqual([]);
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
