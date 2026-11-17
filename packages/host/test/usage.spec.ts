import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_PRICE, DEFAULT_PRICE_TABLE, UsageResponse } from "@hibot/protocol";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";
import { estimateCost, localDayKey, priceFor, summarizeUsage } from "../src/usage.js";

/** 固定时刻：2026-03-05 10:00 本地时间。按天分组的用例不能依赖"今天是几号" */
const DAY = new Date(2026, 2, 5, 10, 0, 0).getTime();

const row = (overrides: Partial<Parameters<typeof summarizeUsage>[0][number]> = {}) => ({
  createdAt: DAY,
  agentId: "default",
  model: "gpt-4o",
  promptTokens: 0,
  completionTokens: 0,
  ...overrides,
});

describe("估算花费", () => {
  it("按每百万 token 的单价折算：1M 输入 + 1M 输出 = 12.5 美元", () => {
    // gpt-4o 公开标价 2.5 / 10 美元每百万 token
    expect(estimateCost({ model: "gpt-4o", promptTokens: 1_000_000, completionTokens: 1_000_000 })).toBe(12.5);
    expect(estimateCost({ model: "gpt-4o", promptTokens: 1_000, completionTokens: 0 })).toBe(0.0025);
  });

  it("带日期后缀的模型名按最长前缀命中，不会掉到默认价", () => {
    // gpt-4o-mini 比 gpt-4o 便宜一个量级；前缀匹配要取更长的那条
    expect(priceFor("gpt-4o-mini-2024-07-18")).toEqual(DEFAULT_PRICE_TABLE["gpt-4o-mini"]);
    expect(priceFor("GPT-4O")).toEqual(DEFAULT_PRICE_TABLE["gpt-4o"]);
    // 认不出来的走默认档：宁可给个中位价，也不显示 $0 谎称免费
    expect(priceFor("some-self-hosted-model")).toEqual(DEFAULT_MODEL_PRICE);
    expect(priceFor("")).toEqual(DEFAULT_MODEL_PRICE);
  });

  it("负数、NaN、缺字段全部退化成 0，绝不产生 NaN", () => {
    const bad = estimateCost({ model: "gpt-4o", promptTokens: -10, completionTokens: Number.NaN });
    expect(bad).toBe(0);
    const nanPrice = estimateCost(
      { model: "x", promptTokens: 10, completionTokens: 10 },
      { x: { input: Number.NaN, output: -1 } },
    );
    expect(nanPrice).toBe(0);
    for (const value of [bad, nanPrice, summarizeUsage([], { groupBy: "day" }).total.costUsd]) {
      expect(Number.isNaN(value)).toBe(false);
    }
  });
});

describe("分组汇总", () => {
  it("按天：同一个本地日期合成一组，组按日期正序", () => {
    const nextDay = DAY + 24 * 60 * 60 * 1000;
    const { total, groups } = summarizeUsage(
      [
        row({ promptTokens: 100, completionTokens: 50 }),
        row({ promptTokens: 200, completionTokens: 100 }),
        row({ createdAt: nextDay, promptTokens: 10, completionTokens: 5 }),
      ],
      { groupBy: "day" },
    );

    expect(groups.map((g) => g.key)).toEqual([localDayKey(DAY), localDayKey(nextDay)]);
    expect(groups[0]?.totalTokens).toBe(450);
    expect(groups[1]?.totalTokens).toBe(15);
    expect(total.totalTokens).toBe(465);
    expect(total.promptTokens).toBe(310);
    // 分组的花费之和必须等于总花费：有一处算法漂了，两个数字就会互相打架
    expect(Math.round((groups[0]?.costUsd ?? 0) * 1e6 + (groups[1]?.costUsd ?? 0) * 1e6) / 1e6).toBe(total.costUsd);
  });

  it("按 Bot：token 多的排前面（用户问的是「哪个最贵」），名字由调用方给", () => {
    const { groups } = summarizeUsage(
      [
        row({ agentId: "a", promptTokens: 10 }),
        row({ agentId: "b", promptTokens: 900 }),
        row({ agentId: null, promptTokens: 5 }),
      ],
      { groupBy: "agent", labelOf: (id) => (id === null ? "未知来源" : `Bot-${id}`) },
    );

    expect(groups.map((g) => g.key)).toEqual(["b", "a", "unknown"]);
    expect(groups.map((g) => g.label)).toEqual(["Bot-b", "Bot-a", "未知来源"]);
    expect(groups.map((g) => g.totalTokens)).toEqual([900, 10, 5]);
  });

  it("没有任何数据时是 0 与空数组，不是 NaN", () => {
    const { total, groups } = summarizeUsage([], { groupBy: "agent" });
    expect(groups).toEqual([]);
    expect(total).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 });
  });
});

describe("用量接口", () => {
  it("聊一句就有一条用量：token 数来自网关的 usage，网关与模型如实落库", async () => {
    const { app, db, usage } = makeHost({
      provider: scriptedProvider([textEvents("你好呀")]),
    });
    try {
      const sessionId = await createSession(app);
      const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sessionId, text: "你好", clientMessageId: "u-1" }),
      });
      expect(sent.status).toBe(200);

      const stored = usage.list();
      expect(stored).toHaveLength(1);
      // 注入的替身也有 id：不去猜用户配的是哪个网关
      expect(stored[0]?.providerId).toBe("mock");
      expect(stored[0]?.model).toBe("mock-model");
      expect(stored[0]?.totalTokens).toBe(15);

      const res = await app.request("/v1/usage?groupBy=agent", { headers: auth });
      expect(res.status).toBe(200);
      const body = UsageResponse.parse(await res.json());
      expect(body.estimated).toBe(true);
      expect(body.currency).toBe("USD");
      expect(body.total.totalTokens).toBe(15);
      expect(body.total.costUsd).toBeGreaterThan(0);
      expect(body.groups).toHaveLength(1);
      // Bot 名由宿主补上：渲染器不再自己查一遍 agents
      expect(body.groups[0]?.label).toBe("HiBot");
    } finally {
      db.close();
    }
  });

  it("还没有用量时返回 0 与空数组，不是 404", async () => {
    const { app, db } = makeHost();
    try {
      const res = await app.request("/v1/usage", { headers: auth });
      expect(res.status).toBe(200);
      const body = UsageResponse.parse(await res.json());
      expect(body.groups).toEqual([]);
      expect(body.total).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0 });
    } finally {
      db.close();
    }
  });

  it("groupBy / from 写坏了直接 400：悄悄当成默认值会给出一个错误的数", async () => {
    const { app, db } = makeHost();
    try {
      expect((await app.request("/v1/usage?groupBy=hour", { headers: auth })).status).toBe(400);
      expect((await app.request("/v1/usage?from=yesterday", { headers: auth })).status).toBe(400);
      expect((await app.request("/v1/usage?to=NaN", { headers: auth })).status).toBe(400);
      // 合法的空串 = 不限时间，不报错
      expect((await app.request("/v1/usage?from=", { headers: auth })).status).toBe(200);
    } finally {
      db.close();
    }
  });

  it("网关不回 usage 就一条都不记：记 0 会让用量页看起来像统计坏了", async () => {
    const { app, db, usage } = makeHost({
      provider: scriptedProvider([[{ type: "text_delta", text: "没有用量信息" }, { type: "done", finishReason: "stop" }]]),
    });
    try {
      const sessionId = await createSession(app);
      const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sessionId, text: "你好", clientMessageId: "u-2" }),
      });
      expect(sent.status).toBe(200);
      expect(usage.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("taskId 过滤：只回这个任务名下的用量", async () => {
    const { app, db, usage } = makeHost();
    try {
      const sessionId = await createSession(app);
      const base = { sessionId, agentId: "default", providerId: "mock", model: "mock-model" };
      const owned = usage.record({ ...base, promptTokens: 100, completionTokens: 0, taskId: "task-1" });
      usage.record({ ...base, promptTokens: 900, completionTokens: 0 });

      const res = await app.request("/v1/usage?taskId=task-1", { headers: auth });
      expect(res.status).toBe(200);
      const body = UsageResponse.parse(await res.json());
      expect(body.total.totalTokens).toBe(100);
      expect(body.groups).toHaveLength(1);
      expect(owned.taskId).toBe("task-1");

      // 别的任务查不到就是 0，不是 404：任务详情少一行比整块报错好
      const none = await app.request("/v1/usage?taskId=task-2", { headers: auth });
      expect(UsageResponse.parse(await none.json()).total.totalTokens).toBe(0);
    } finally {
      db.close();
    }
  });

  it(
    "这一轮起了后台任务：用量挂到那个任务名下（任务详情要显示「本任务花了多少」）",
    async () => {
      const command = 'node -e "setTimeout(() => {}, 60000)"';
      const { app, jobs, tasks, db, usage } = makeHost({
        provider: scriptedProvider([
          toolCallEvents("call-1", "run_command", { command }),
          textEvents("已经转后台了"),
        ]),
      });
      try {
        const sessionId = await createSession(app);
        const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ sessionId, text: "跑个长任务", clientMessageId: "u-3" }),
        });
        expect(sent.status).toBe(200);

        // 命令要 5 秒才转后台，所以这一轮结束时任务已经存在
        const task = tasks.list("all")[0];
        expect(task).toBeDefined();
        const stored = usage.list();
        expect(stored).toHaveLength(1);
        expect(stored[0]?.taskId).toBe(task?.id);

        const res = await app.request(`/v1/usage?taskId=${task?.id ?? ""}`, { headers: auth });
        expect(UsageResponse.parse(await res.json()).total.totalTokens).toBe(15);
      } finally {
        // 别留一个 60 秒的孤儿进程
        jobs.stopAll();
        db.close();
      }
    },
    30_000,
  );
});
