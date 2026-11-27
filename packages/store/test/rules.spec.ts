import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createRulesRepo } from "../src/rules.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const rules = createRulesRepo(db);
  return { db, rules };
}

describe("定时规则仓储", () => {
  it("建一条规则：字段完整、默认启用、没有运行痕迹", () => {
    const { db, rules } = setup();
    const row = rules.create({
      agentId: "default",
      name: "早报",
      prompt: "写一份昨天的日报",
      cron: "0 9 * * *",
    });

    const back = rules.get(row.id);
    expect(back).not.toBeNull();
    expect(back?.agentId).toBe("default");
    expect(back?.name).toBe("早报");
    expect(back?.prompt).toBe("写一份昨天的日报");
    expect(back?.cron).toBe("0 9 * * *");
    expect(back?.enabled).toBe(true);
    expect(back?.lastRunAt).toBeNull();
    expect(back?.lastStatus).toBeNull();
    expect(back?.lastSessionId).toBeNull();
    expect(back?.failCount).toBe(0);
    expect(back?.pausedReason).toBeNull();
    // 时间列是 ISO 串：能被 Date.parse 认出来，界面直接 new Date() 就能格式化
    expect(Number.isFinite(Date.parse(back?.createdAt ?? ""))).toBe(true);
    expect(Number.isFinite(Date.parse(back?.updatedAt ?? ""))).toBe(true);
    db.close();
  });

  it("list 按创建顺序，可以按 Bot 过滤", () => {
    const { db, rules } = setup();
    const first = rules.create({ agentId: "default", name: "A", prompt: "a", cron: "0 9 * * *" });
    const second = rules.create({ agentId: "default", name: "B", prompt: "b", cron: "0 10 * * *" });

    expect(rules.list().map((r) => r.id)).toEqual([first.id, second.id]);
    expect(rules.list("default").map((r) => r.id)).toEqual([first.id, second.id]);
    // 没有规则的那个 Bot 拿到空列表，不是别人的规则
    expect(rules.list("nobody")).toEqual([]);
    db.close();
  });

  it("listDue 只给启用中、且没被自动暂停的规则", () => {
    const { db, rules } = setup();
    const live = rules.create({ agentId: "default", name: "在跑", prompt: "a", cron: "0 9 * * *" });
    const off = rules.create({ agentId: "default", name: "关了", prompt: "b", cron: "0 9 * * *" });
    const paused = rules.create({ agentId: "default", name: "挂了", prompt: "c", cron: "0 9 * * *" });
    rules.update(off.id, { enabled: false });
    rules.pause(paused.id, "连续 3 次失败");

    expect(rules.listDue().map((r) => r.id)).toEqual([live.id]);
    db.close();
  });

  it("update 只改传进来的字段，没传的原样留着", () => {
    const { db, rules } = setup();
    const row = rules.create({ agentId: "default", name: "早报", prompt: "写日报", cron: "0 9 * * *" });

    const renamed = rules.update(row.id, { name: "晚报" });
    expect(renamed?.name).toBe("晚报");
    expect(renamed?.cron).toBe("0 9 * * *");
    expect(renamed?.prompt).toBe("写日报");

    const recron = rules.update(row.id, { cron: "30 18 * * *" });
    expect(recron?.cron).toBe("30 18 * * *");
    expect(recron?.name).toBe("晚报");
    expect(rules.update("nope", { name: "x" })).toBeNull();
    db.close();
  });

  it("重新启用会清掉暂停痕迹，手动停用也不会留着旧原因", () => {
    const { db, rules } = setup();
    const row = rules.create({ agentId: "default", name: "早报", prompt: "写日报", cron: "0 9 * * *" });
    const at = new Date().toISOString();
    rules.markRun(row.id, { at, status: "failed", sessionId: null });
    rules.markRun(row.id, { at, status: "failed", sessionId: null });
    rules.pause(row.id, "连续 3 次失败");
    expect(rules.get(row.id)?.failCount).toBe(2);

    const enabled = rules.update(row.id, { enabled: true });
    expect(enabled?.enabled).toBe(true);
    expect(enabled?.failCount).toBe(0);
    expect(enabled?.pausedReason).toBeNull();

    // 手动关掉一条正常规则：只动开关，不写原因（不是我们替它关的，没什么好解释的）
    const normal = rules.create({ agentId: "default", name: "晚报", prompt: "写晚报", cron: "0 18 * * *" });
    const disabled = rules.update(normal.id, { enabled: false });
    expect(disabled?.enabled).toBe(false);
    expect(disabled?.pausedReason).toBeNull();
    expect(disabled?.failCount).toBe(0);
    db.close();
  });

  it("markRun：失败累加，成功清零，跳过不动计数", () => {
    const { db, rules } = setup();
    const row = rules.create({ agentId: "default", name: "早报", prompt: "写日报", cron: "0 9 * * *" });
    const base = Date.parse("2026-03-05T01:00:00.000Z");

    const failed = rules.markRun(row.id, {
      at: new Date(base).toISOString(),
      status: "failed",
      sessionId: null,
    });
    expect(failed?.failCount).toBe(1);
    expect(failed?.lastStatus).toBe("failed");

    const again = rules.markRun(row.id, {
      at: new Date(base + 1000).toISOString(),
      status: "failed",
      sessionId: null,
    });
    expect(again?.failCount).toBe(2);

    // 跳过既不是失败也不是成功：计数原地不动
    const skipped = rules.markRun(row.id, {
      at: new Date(base + 2000).toISOString(),
      status: "skipped",
      sessionId: null,
    });
    expect(skipped?.failCount).toBe(2);
    expect(skipped?.lastStatus).toBe("skipped");

    const ok = rules.markRun(row.id, {
      at: new Date(base + 3000).toISOString(),
      status: "ok",
      sessionId: "session-1",
    });
    expect(ok?.failCount).toBe(0);
    expect(ok?.lastStatus).toBe("ok");
    expect(ok?.lastSessionId).toBe("session-1");

    expect(rules.markRun("nope", { at: new Date(base).toISOString(), status: "ok", sessionId: null })).toBeNull();
    db.close();
  });

  it("last_run_at 只前进不后退：重叠的两笔写账不会把时间拉回过去", () => {
    const { db, rules } = setup();
    const row = rules.create({ agentId: "default", name: "每分钟", prompt: "干活", cron: "* * * * *" });
    const later = "2026-03-05T02:00:00.000Z";
    const earlier = "2026-03-05T01:00:00.000Z";

    rules.markRun(row.id, { at: later, status: "skipped", sessionId: null });
    rules.markRun(row.id, { at: earlier, status: "ok", sessionId: "session-1" });

    const back = rules.get(row.id);
    // 结论按最后一笔走（这一轮确实成功了），但时间戳不能倒回去
    expect(back?.lastStatus).toBe("ok");
    expect(back?.lastRunAt).toBe(later);

    rules.touchRun(row.id, earlier);
    expect(rules.get(row.id)?.lastRunAt).toBe(later);
    db.close();
  });

  it("pause 写原因并停用；删除之后读不到", () => {
    const { db, rules } = setup();
    const row = rules.create({ agentId: "default", name: "早报", prompt: "写日报", cron: "0 9 * * *" });

    const paused = rules.pause(row.id, "连续 3 次失败");
    expect(paused?.enabled).toBe(false);
    expect(paused?.pausedReason).toBe("连续 3 次失败");
    expect(rules.pause("nope", "x")).toBeNull();

    expect(rules.remove(row.id)).toBe(true);
    expect(rules.get(row.id)).toBeNull();
    expect(rules.remove(row.id)).toBe(false);
    db.close();
  });

  it("Bot 被硬删时规则跟着级联删除（外键兜底）", () => {
    const { db, rules } = setup();
    db.prepare(
      "INSERT INTO agents (id, name, emoji, persona, tier, created_at, updated_at) VALUES ('tmp', '临时', '🤖', '', 'workspace', 0, 0)",
    ).run();
    const row = rules.create({ agentId: "tmp", name: "临时规则", prompt: "x", cron: "0 9 * * *" });
    expect(rules.get(row.id)).not.toBeNull();

    db.prepare("DELETE FROM agents WHERE id = 'tmp'").run();
    expect(rules.get(row.id)).toBeNull();
    db.close();
  });
});
