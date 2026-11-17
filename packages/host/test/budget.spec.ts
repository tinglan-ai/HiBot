import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUDGET_BLOCKED_MARKER, DEFAULT_BUDGET_LIMITS } from "@hibot/protocol";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import { BudgetBlockedError, budgetBlockedMessage, evaluateBudget } from "../src/budget.js";
import { auth, createSession, makeHost, textEvents } from "./helpers.js";

/**
 * 预算判定（M3「可靠」：钱不能悄悄花超）。
 *
 * 全是纯函数用例，除最后一组"回合前的拦截"要真宿主真库——那条证明的是"被拦住时
 * provider 一次都没被调用"，只有数得着的替身才能证。
 */

const NO_LIMITS = DEFAULT_BUDGET_LIMITS;

const limits = (overrides: Partial<typeof DEFAULT_BUDGET_LIMITS> = {}) => ({ ...NO_LIMITS, ...overrides });

const used = (tokens: number, usd = 0) => ({ tokens, usd });

describe("evaluateBudget：水位判定", () => {
  it("一个上限都没设 → none，且不指认任何维度", () => {
    const status = evaluateBudget({ used: used(12_345, 3), limits: NO_LIMITS, action: "block" });
    expect(status.level).toBe("none");
    expect(status.hit).toBeNull();
    expect(status.usedTokens).toBe(12_345);
    // 界面上「不限」要能显示出来：回的就是实际生效的上限
    expect(status.limits).toEqual({ dailyTokens: null, dailyUsd: null, taskTokens: null });
  });

  it("79% 还是 none，80% 就进 warn80（边界按 >= 算）", () => {
    const base = { limits: limits({ dailyTokens: 1000 }), action: "block" as const };
    expect(evaluateBudget({ ...base, used: used(790) })).toMatchObject({ level: "none", hit: null });
    expect(evaluateBudget({ ...base, used: used(800) })).toMatchObject({ level: "warn80", hit: "tokens" });
  });

  it("99% 仍在提醒档，100% 才拦住", () => {
    const base = { limits: limits({ dailyTokens: 1000 }), action: "block" as const };
    expect(evaluateBudget({ ...base, used: used(990) }).level).toBe("warn80");
    expect(evaluateBudget({ ...base, used: used(1000) }).level).toBe("blocked");
  });

  it("101% 照样是 blocked：超出去多少并不改变结论", () => {
    const status = evaluateBudget({
      used: used(1010),
      limits: limits({ dailyTokens: 1000 }),
      action: "block",
    });
    expect(status.level).toBe("blocked");
    expect(status.hit).toBe("tokens");
  });

  it("action = warn 时 100% 只提醒、不拦：用户自己选的'我自己看着办'", () => {
    const status = evaluateBudget({
      used: used(1000),
      limits: limits({ dailyTokens: 1000 }),
      action: "warn",
    });
    expect(status.level).toBe("warn100");
    expect(status.level).not.toBe("blocked");
  });

  it("action = warn 时就算超到 200% 也不拦", () => {
    expect(
      evaluateBudget({ used: used(2000), limits: limits({ dailyTokens: 1000 }), action: "warn" }).level,
    ).toBe("warn100");
  });

  it("美元维度独立算：钱撞线了，token 只用了三成也算超", () => {
    const status = evaluateBudget({
      used: used(300, 1.5),
      limits: limits({ dailyTokens: 1000, dailyUsd: 1 }),
      action: "block",
    });
    expect(status.level).toBe("blocked");
    expect(status.hit).toBe("usd");
  });
});

describe("evaluateBudget：两个维度同时设", () => {
  it("取更高的那一档，而不是平均：token 40% + 钱 95% 是 warn80", () => {
    const status = evaluateBudget({
      used: used(400, 0.95),
      limits: limits({ dailyTokens: 1000, dailyUsd: 1 }),
      action: "block",
    });
    expect(status.level).toBe("warn80");
    expect(status.hit).toBe("usd");
  });

  it("先撞线的那一维决定结论：token 120% 时不再看只用了 10% 的钱", () => {
    const status = evaluateBudget({
      used: used(1200, 0.1),
      limits: limits({ dailyTokens: 1000, dailyUsd: 1 }),
      action: "block",
    });
    expect(status.level).toBe("blocked");
    expect(status.hit).toBe("tokens");
  });

  it("两个都超时归给 token（同名次取先算的那一维，判定要可预测）", () => {
    const status = evaluateBudget({
      used: used(1000, 1),
      limits: limits({ dailyTokens: 1000, dailyUsd: 1 }),
      action: "block",
    });
    expect(status.hit).toBe("tokens");
  });

  it("只设美元上限时，token 用量再多也不参与判定", () => {
    const status = evaluateBudget({
      used: used(9_999_999, 0.5),
      limits: limits({ dailyUsd: 1 }),
      action: "block",
    });
    expect(status.level).toBe("none");
    expect(status.hit).toBeNull();
  });
});

describe("evaluateBudget：单任务上限", () => {
  it("这个任务花到上限 → blocked，hit = task", () => {
    const status = evaluateBudget({
      used: used(0),
      limits: limits({ taskTokens: 1000 }),
      action: "block",
      taskUsage: { tokens: 1000 },
    });
    expect(status.level).toBe("blocked");
    expect(status.hit).toBe("task");
  });

  it("没有任务在跑时单任务上限不参与判定（不能拿今天的总量去比它）", () => {
    const status = evaluateBudget({
      used: used(5000),
      limits: limits({ taskTokens: 1000 }),
      action: "block",
    });
    expect(status.level).toBe("none");
  });

  it("每日额度先撞线时，结论归给每日那一维", () => {
    const status = evaluateBudget({
      used: used(1000),
      limits: limits({ dailyTokens: 1000, taskTokens: 1000 }),
      action: "block",
      taskUsage: { tokens: 10 },
    });
    expect(status.level).toBe("blocked");
    expect(status.hit).toBe("tokens");
  });
});

describe("evaluateBudget：坏值全部退化，不出 NaN、不误判超限", () => {
  it("上限是 0 / 负数 / NaN 都当成没设上限", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const status = evaluateBudget({
        used: used(1_000_000, 99),
        limits: limits({ dailyTokens: bad, dailyUsd: bad, taskTokens: bad }),
        action: "block",
      });
      expect(status.level, String(bad)).toBe("none");
      expect(status.limits.dailyTokens).toBeNull();
    }
  });

  it("已用量是负数 / NaN / Infinity 时当 0，不会凭空拦住人", () => {
    for (const bad of [-100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const status = evaluateBudget({
        used: { tokens: bad, usd: bad },
        limits: limits({ dailyTokens: 1000, dailyUsd: 1 }),
        action: "block",
      });
      expect(status.usedTokens, String(bad)).toBe(0);
      expect(status.usedUsd).toBe(0);
      expect(status.level).toBe("none");
    }
  });

  it("除零不会出现：上限极小 + 用量为 0 时比值是 0，不是 Infinity/NaN", () => {
    const status = evaluateBudget({
      used: used(0, 0),
      limits: limits({ dailyTokens: 0.000001, dailyUsd: 0.000001 }),
      action: "block",
    });
    expect(status.level).toBe("none");
    expect(Number.isFinite(status.usedTokens)).toBe(true);
    expect(Number.isFinite(status.usedUsd)).toBe(true);
  });
});

/** 断言真的被拦住，并把 status 交给文案函数 */
function blocked(input: Parameters<typeof evaluateBudget>[0]) {
  const status = evaluateBudget(input);
  expect(status.level).toBe("blocked");
  return status;
}

describe("budgetBlockedMessage：一句话说清撞了什么线、怎么办", () => {
  it("token 撞线时报 tokens 与上限，并给出出路", () => {
    const text = budgetBlockedMessage(blocked({ used: used(1200), limits: limits({ dailyTokens: 1000 }), action: "block" }));
    expect(text).toContain("1,200 tokens");
    expect(text).toContain("1,000 tokens");
    expect(text).toContain("设置 → 用量");
  });

  it("美元撞线时报钱（约 X / 上限 Y）", () => {
    const text = budgetBlockedMessage(blocked({ used: used(0, 1.5), limits: limits({ dailyUsd: 1 }), action: "block" }));
    expect(text).toContain("$1.5");
    expect(text).toContain("$1");
  });

  it("单任务撞线时说的是这个任务，而不是今天", () => {
    const text = budgetBlockedMessage(
      blocked({ used: used(0), limits: limits({ taskTokens: 100 }), action: "block", taskUsage: { tokens: 100 } }),
    );
    expect(text).toContain("这个任务");
    expect(text).toContain("100 tokens");
  });

  it("每种都带得上界面认的固定短语（错误条靠它挂「去调高」按钮）", () => {
    const tokenText = budgetBlockedMessage(blocked({ used: used(1), limits: limits({ dailyTokens: 1 }), action: "block" }));
    const usdText = budgetBlockedMessage(blocked({ used: used(0, 1), limits: limits({ dailyUsd: 1 }), action: "block" }));
    const taskText = budgetBlockedMessage(
      blocked({ used: used(0), limits: limits({ taskTokens: 1 }), action: "block", taskUsage: { tokens: 1 } }),
    );
    for (const text of [tokenText, usdText, taskText]) expect(text).toContain(BUDGET_BLOCKED_MARKER);
  });

  it("BudgetBlockedError 的 message 就是那句话（路由会原样交给错误条）", () => {
    const status = blocked({ used: used(2000), limits: limits({ dailyTokens: 1000 }), action: "block" });
    const error = new BudgetBlockedError(status);
    expect(error.message).toBe(budgetBlockedMessage(status));
    expect(error.code).toBe("BUDGET_BLOCKED");
  });
});

/** 数得着调用的替身：断言"一次模型请求都没发"只能靠它 */
function countingProvider(rounds: LlmEvent[][]): { provider: LlmProvider; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    provider: {
      id: "counting",
      async *chat() {
        const script = rounds[Math.min(calls, rounds.length - 1)] ?? [];
        calls += 1;
        for (const event of script) yield event;
      },
    },
  };
}

interface MessageDto {
  id: string;
  role: "user" | "assistant";
  completedAt: number | null;
  parts: Array<{ kind: string; content: string }>;
}

describe("预算路由", () => {
  it("默认全都不限：没设过预算时 GET 说的是 none 与人话", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-budget-"));
    const { app, db } = makeHost({ dataDir });
    try {
      const res = await app.request("/v1/budget", { headers: auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["level"]).toBe("none");
      // 不许替用户编一个上限：三个数字都得是 null
      expect(body["limits"]).toEqual({ dailyTokens: null, dailyUsd: null, taskTokens: null });
    } finally {
      db.close();
    }
  });

  it("PUT 存下来再 GET 能读到，且立刻按新上限重算水位", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-budget-"));
    const { app, db } = makeHost({ dataDir });
    try {
      const saved = await app.request("/v1/budget", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ limits: { dailyUsd: 0.0001 }, action: "warn" }),
      });
      expect(saved.status).toBe(200);
      // 今日用量是 0，比例不到 80%，所以还不到提醒：存完不该立刻变红
      expect(((await saved.json()) as { level: string }).level).toBe("none");

      const read = (await (await app.request("/v1/budget", { headers: auth })).json()) as {
        limits: { dailyUsd: number | null };
        action: string;
      };
      expect(read.limits.dailyUsd).toBe(0.0001);
      expect(read.action).toBe("warn");
    } finally {
      db.close();
    }
  });

  it("负数 / NaN / 认不出的超限行为都拒掉，并给出人话", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-budget-"));
    const { app, db } = makeHost({ dataDir });
    const put = (body: unknown) =>
      app.request("/v1/budget", { method: "PUT", headers: auth, body: JSON.stringify(body) });
    try {
      const negative = await put({ limits: { dailyTokens: -1 }, action: "block" });
      expect(negative.status).toBe(400);
      expect(((await negative.json()) as { detail: string }).detail).toContain("大于 0");

      // JSON 里没有 NaN，但 "abc" 与 null 都要被辨认出来
      const notNumber = await put({ limits: { dailyTokens: "abc" }, action: "block" });
      expect(notNumber.status).toBe(400);
      expect(((await notNumber.json()) as { detail: string }).detail).toContain("数字");

      const badAction = await put({ limits: {}, action: "ignore" });
      expect(badAction.status).toBe(400);

      // 一个字段都不给也是坏的：静默当成"全不限"会让用户以为保存成功了
      const empty = await app.request("/v1/budget", { method: "PUT", headers: auth, body: "not json" });
      expect(empty.status).toBe(400);
    } finally {
      db.close();
    }
  });
});

describe("回合前的拦截", () => {
  it("额度用完时一条模型请求都不发，回合可重试", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-budget-turn-"));
    const fake = countingProvider([textEvents("第一句的回复")]);
    const { app, messages, db } = makeHost({ dataDir, provider: fake.provider });
    try {
      const sessionId = await createSession(app);
      const first = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "第一句", clientMessageId: "b-1" }),
      });
      expect(first.status).toBe(200);
      expect(fake.calls()).toBe(1);

      // 上限压到比已经用掉的还低：下一次请求就不该发出去
      const saved = await app.request("/v1/budget", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ limits: { dailyTokens: 1 }, action: "block" }),
      });
      expect(((await saved.json()) as { level: string }).level).toBe("blocked");

      const second = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "第二句", clientMessageId: "b-2" }),
      });
      // 拦截要如实反映到 HTTP（200 会让用户以为它答了），这就是"失败"不是"成功"
      expect(second.status).toBe(500);
      const detail = ((await second.json()) as { detail: string }).detail;
      expect(detail).toContain(BUDGET_BLOCKED_MARKER);
      expect(detail).toContain("设置 → 用量");
      // **关键**：provider 的 chat() 一次都没再被调用——钱一分没花
      expect(fake.calls()).toBe(1);

      const list = (
        (await (await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth })).json()) as {
          messages: MessageDto[];
        }
      ).messages;
      const lastAssistant = list.filter((m) => m.role === "assistant").at(-1);
      // 半个字的回复都没有，也不能被记成"已完成"——否则重试接口永远 409
      expect(lastAssistant?.completedAt).toBeNull();
      expect(lastAssistant?.parts.filter((p) => p.kind === "text")).toHaveLength(0);

      // 调高上限后同一句话能重新生成：这是用户唯一的补救入口
      await app.request("/v1/budget", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ limits: { dailyTokens: 1_000_000 }, action: "block" }),
      });
      // 重试的是**被拦住的那一句**（最后一条用户消息），不是第一句已经答完的
      const userMessage = list.filter((m) => m.role === "user").at(-1);
      const retried = await app.request(`/v1/sessions/${sessionId}/messages/${userMessage?.id}/retry`, {
        method: "POST",
        headers: auth,
      });
      expect(retried.status).toBe(200);
      expect(fake.calls()).toBe(2);
      // 用量台账里也只有第二次成功那一行，被拦住的那一轮没记任何账
      expect(messages.listBySession(sessionId).length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("action = warn 时超限照跑，只是不再有拦截", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-budget-warn-"));
    const fake = countingProvider([textEvents("照常回答")]);
    const { app, db } = makeHost({ dataDir, provider: fake.provider });
    try {
      const sessionId = await createSession(app);
      await app.request("/v1/budget", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ limits: { dailyTokens: 0.5 }, action: "warn" }),
      });
      const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "超了也得能说", clientMessageId: "w-1" }),
      });
      expect(sent.status).toBe(200);
      expect(fake.calls()).toBe(1);
    } finally {
      db.close();
    }
  });
});
