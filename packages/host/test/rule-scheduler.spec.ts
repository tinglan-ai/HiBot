import { describe, expect, it } from "vitest";
import { createRulesRepo, defaultMigrationsDir, migrate, openDb, type RuleRow } from "@hibot/store";
import { AUTO_PAUSE_REASON, RuleScheduler, type ScheduledTurnHandle } from "../src/rules.js";

/**
 * 假时钟 + 假定时器。
 *
 * 不注入的话，这个文件里每一条用例都要等真实时间——最早的一条也要等到明天 9 点，
 * 那就等于没法测。advance() 把"时间往前走"和"到点的回调真的执行"做成一步，
 * 顺带把执行中新排出来的定时器也一并处理掉。
 */
class FakeClock {
  current: number;
  #nextHandle = 1;
  #timers = new Map<number, { at: number; run: () => void }>();

  constructor(now: Date) {
    this.current = now.getTime();
  }

  now = (): number => this.current;

  setTimer = (run: () => void, delayMs: number): unknown => {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.#timers.set(handle, { at: this.current + delayMs, run });
    return handle;
  };

  clearTimer = (handle: unknown): void => {
    // as: 句柄就是本类 setTimer 发出去的自增数字
    this.#timers.delete(handle as number);
  };

  /** 还没被清掉、也没到点的定时器数 */
  get pending(): number {
    return this.#timers.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      const next = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .toSorted((a, b) => a[1].at - b[1].at)[0];
      if (next === undefined) break;
      const [handle, timer] = next;
      this.#timers.delete(handle);
      this.current = Math.max(this.current, timer.at);
      timer.run();
      await flush();
    }
    this.current = target;
    await flush();
  }
}

/** 冲刷微任务：调度器的落账是一串 then/finally，不冲够就断言不到 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const noop = (): void => {};

/** 一个可以手动决定何时结束的 Promise：用来模拟"这一轮还没跑完" */
function pending(): { finished: Promise<void>; settle: () => void } {
  let settle: () => void = noop;
  const finished = new Promise<void>((done) => {
    settle = done;
  });
  return { finished, settle };
}

const quietLogger = {
  info: (): void => {},
  warn: (): void => {},
  error: (): void => {},
};

function setup(now: Date) {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const rules = createRulesRepo(db);
  const clock = new FakeClock(now);
  return { db, rules, clock };
}

/** 假的一轮：记下每次被要求跑的是哪条规则 */
function makeRunner(outcome?: () => Promise<void>) {
  const calls: string[] = [];
  const runRule = (rule: RuleRow): ScheduledTurnHandle => {
    calls.push(rule.id);
    return {
      sessionId: `session-${calls.length}`,
      finished: outcome === undefined ? Promise.resolve() : outcome(),
    };
  };
  return { calls, runRule };
}

/** 每天 9 点，昨天跑过一次 —— 这是最普通的一条规则 */
function dailyRule(rules: ReturnType<typeof createRulesRepo>, lastRunAt: Date): RuleRow {
  const row = rules.create({ agentId: "default", name: "早报", prompt: "写一份昨天的日报", cron: "0 9 * * *" });
  rules.touchRun(row.id, lastRunAt.toISOString());
  // 重读：touchRun 写过的时间戳要拿到手，后面断言才对得上
  return rules.get(row.id) as RuleRow;
}

describe("RuleScheduler", () => {
  it("到点触发一次，并记成 ok + 会话 id；第二天同一时刻再跑一次", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 8, 59, 0, 0));
    const rule = dailyRule(rules, new Date(2026, 2, 4, 9, 0, 0, 0));
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    // 还没到点：一次都不该跑
    expect(runner.calls).toEqual([]);

    await clock.advance(60_000);
    expect(runner.calls).toEqual([rule.id]);
    const afterRun = rules.get(rule.id);
    expect(afterRun?.lastStatus).toBe("ok");
    expect(afterRun?.lastSessionId).toBe("session-1");
    expect(afterRun?.failCount).toBe(0);

    // 再过一整天：第二条也跑掉，说明排期没有停在第一次
    await clock.advance(24 * 60 * 60 * 1000);
    expect(runner.calls).toHaveLength(2);

    scheduler.stop();
    db.close();
  });

  it("上一轮还没跑完时到点：跳过本次并记 skipped，不重叠", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 12, 0, 30, 0));
    const rule = rules.create({ agentId: "default", name: "每分钟", prompt: "看看有没有新邮件", cron: "* * * * *" });
    const held = pending();
    const runner = makeRunner(() => held.finished);
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    await clock.advance(30_000);
    expect(runner.calls).toEqual([rule.id]);
    expect(rules.get(rule.id)?.lastStatus).toBeNull();

    // 第二分钟到点：上一轮还挂着
    await clock.advance(60_000);
    expect(runner.calls).toEqual([rule.id]);
    expect(rules.get(rule.id)?.lastStatus).toBe("skipped");

    held.settle();
    await flush();
    scheduler.stop();
    db.close();
  });

  it("失败三次自动暂停，之后再也不会自己跑", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 12, 0, 30, 0));
    const rule = rules.create({ agentId: "default", name: "每分钟", prompt: "检查构建", cron: "* * * * *" });
    const runner = makeRunner(() => Promise.reject(new Error("网关报错")));
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    await clock.advance(60_000);
    expect(rules.get(rule.id)?.failCount).toBe(1);
    await clock.advance(60_000);
    expect(rules.get(rule.id)?.failCount).toBe(2);
    await clock.advance(60_000);

    const paused = rules.get(rule.id);
    expect(paused?.failCount).toBe(3);
    expect(paused?.enabled).toBe(false);
    expect(paused?.pausedReason).toBe(AUTO_PAUSE_REASON);

    // 暂停之后再推十分钟：一次都不该再跑（否则一个坏规则会一直烧模型钱）
    const before = runner.calls.length;
    await clock.advance(10 * 60_000);
    expect(runner.calls).toHaveLength(before);

    scheduler.stop();
    db.close();
  });

  it("错过超过 2 小时只记 skipped，不补跑", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 14, 0, 0, 0));
    const rule = dailyRule(rules, new Date(2026, 2, 4, 9, 0, 0, 0));
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    await flush();

    expect(runner.calls).toEqual([]);
    const afterSkip = rules.get(rule.id);
    expect(afterSkip?.lastStatus).toBe("skipped");
    // 跳过也要写时间戳：否则下次排期还会算出同一个过去的时刻
    expect(Date.parse(afterSkip?.lastRunAt ?? "")).toBe(clock.current);
    // 下一次排到明天 9 点（未来），不是"立刻重试"
    expect(clock.pending).toBe(1);

    scheduler.stop();
    db.close();
  });

  it("错过不到 2 小时：立刻补跑一次", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 9, 30, 0, 0));
    const rule = dailyRule(rules, new Date(2026, 2, 4, 9, 0, 0, 0));
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    await flush();

    expect(runner.calls).toEqual([rule.id]);
    expect(rules.get(rule.id)?.lastStatus).toBe("ok");

    scheduler.stop();
    db.close();
  });

  it("关了很久之后重启：只补不跑积压，历史那几次一条都不补", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 10, 12, 0, 0, 0));
    // 3 月 5 日 9 点最后一次跑；到 3 月 10 日已经错过 5 次
    const rule = dailyRule(rules, new Date(2026, 2, 5, 9, 0, 0, 0));
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    await clock.advance(10 * 60_000);

    expect(runner.calls).toEqual([]);
    expect(rules.get(rule.id)?.lastStatus).toBe("skipped");

    scheduler.stop();
    db.close();
  });

  it("stop() 之后不再触发，也不留悬挂定时器", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 8, 59, 0, 0));
    const rule = dailyRule(rules, new Date(2026, 2, 4, 9, 0, 0, 0));
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    await clock.advance(60_000);
    expect(runner.calls).toEqual([rule.id]);

    scheduler.stop();
    expect(clock.pending).toBe(0);

    // 再推一年：一次都不该再跑
    await clock.advance(365 * 24 * 60 * 60 * 1000);
    expect(runner.calls).toHaveLength(1);

    db.close();
  });

  it("新建的规则要 reschedule 之后才参与排期", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 8, 59, 0, 0));
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    scheduler.start();
    const created = rules.create({ agentId: "default", name: "新规则", prompt: "写周报", cron: "0 9 * * *" });
    await clock.advance(60_000);
    expect(runner.calls).toEqual([]);

    scheduler.reschedule();
    await clock.advance(24 * 60 * 60 * 1000);
    expect(runner.calls).toEqual([created.id]);

    scheduler.stop();
    db.close();
  });

  it("runNow：立刻跑一次，会话 id 同步给出，结果在后台落账", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 12, 0, 0, 0));
    const rule = rules.create({ agentId: "default", name: "手动", prompt: "现在就跑", cron: "0 9 * * *" });
    const runner = makeRunner();
    const scheduler = new RuleScheduler({ rules, runRule: runner.runRule, logger: quietLogger, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

    const handle = scheduler.runNow(rule);
    expect(handle.sessionId).toBe("session-1");
    await flush();

    expect(runner.calls).toEqual([rule.id]);
    expect(rules.get(rule.id)?.lastStatus).toBe("ok");

    // 已经在跑的时候再点一次：明确拒绝，而不是悄悄起第二条
    const held = pending();
    const second = new RuleScheduler({
      rules,
      runRule: makeRunner(() => held.finished).runRule,
      logger: quietLogger,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const target = rules.get(rule.id) as RuleRow;
    second.runNow(target);
    expect(() => second.runNow(target)).toThrowError(/正在跑/u);
    held.settle();
    await flush();

    db.close();
  });

  it("Bot 不在了：不建会话，落一次失败，连续三次之后暂停", async () => {
    const { db, rules, clock } = setup(new Date(2026, 2, 5, 12, 0, 30, 0));
    const rule = rules.create({ agentId: "default", name: "每分钟", prompt: "干活", cron: "* * * * *" });
    const scheduler = new RuleScheduler({
      rules,
      runRule: () => {
        throw new Error("这条规则挂着的 Bot 已经不在了");
      },
      logger: quietLogger,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.start();
    await clock.advance(3 * 60_000);

    const failed = rules.get(rule.id);
    expect(failed?.failCount).toBe(3);
    expect(failed?.lastStatus).toBe("failed");
    expect(failed?.enabled).toBe(false);

    scheduler.stop();
    db.close();
  });
});
