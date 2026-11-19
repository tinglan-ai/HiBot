import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_PRICE, DEFAULT_PRICE_TABLE, Problem, UsageResponse } from "@hibot/protocol";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";
import {
  UNKNOWN_PROVIDER_LABEL,
  estimateCost,
  localDayKey,
  priceFor,
  summarizeUsage,
} from "../src/usage.js";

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

/** 一个带会话的宿主。会话只是用量的外键，这批用例不需要真聊一句 */
async function usageHost() {
  const host = makeHost();
  const sessionId = await createSession(host.app);
  return { ...host, sessionId };
}

/** 打一次 /v1/usage 并按协议解析：解析失败本身就是断言（字段漏接会在这里炸） */
const readUsage = async (app: ReturnType<typeof makeHost>["app"], query = "") =>
  UsageResponse.parse(await (await app.request("/v1/usage" + query, { headers: auth })).json());

/**
 * 「按网关」的接口层测试。
 *
 * 分组算术在 usage.ts 的纯函数里，仓储的 SQL 也有自己的用例；这里守住的是**接线**：
 * 一条请求回来以后，groups / byProvider / total 三处说的是不是同一批行、同一个口径。
 * 这类错（字段漏接、过滤只接了一半、名字查错表）纯函数与仓储都照不出来，
 * 却正好是用户一眼看到的那种「两张表对不上」。
 *
 * 只用 /v1/usage 与仓储造数据，不跑对话：对话那条路径已经有别的用例盯着。
 */
describe("用量接口：按网关", () => {
  it("不带 groupBy 时也回 byProvider，且分组口径还是按天（只加字段，不改语义）", async () => {
    const { app, db, usage, sessionId } = await usageHost();
    try {
      const base = { sessionId, agentId: "default", completionTokens: 0 };
      usage.record({ ...base, providerId: "p-a", model: "gpt-4o", promptTokens: 1_000_000 });
      usage.record({ ...base, providerId: "p-b", model: "gpt-4o-mini", promptTokens: 1_000_000 });

      const body = await readUsage(app);

      // 缺省还是 day：byProvider 是"顺手多给一份"，不是把默认口径换掉
      expect(body.groupBy).toBe("day");
      // 按天那一列没有变：同一天只有一行，key 就是日期本身（label 也还是日期原文）
      expect(body.groups).toHaveLength(1);
      expect(body.groups[0]?.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(body.groups[0]?.label).toBe(body.groups[0]?.key);

      // 但 byProvider 一定在，而且就是这一遍查到的那些用量（两边各 100 万输入）
      expect(body.byProvider).toHaveLength(2);
      expect(body.byProvider.reduce((sum, g) => sum + g.totalTokens, 0)).toBe(body.total.totalTokens);
      expect(body.total.totalTokens).toBe(2_000_000);
      // 钱多的在前：gpt-4o 2.50 美元，gpt-4o-mini 0.15 美元
      expect(body.byProvider.map((g) => g.providerId)).toEqual(["p-a", "p-b"]);
      expect(body.byProvider.map((g) => g.costUsd)).toEqual([2.5, 0.15]);
    } finally {
      db.close();
    }
  });

  it("groupBy=provider：groups 与 byProvider 顺序、金额逐个对齐（金额降序）", async () => {
    const { app, db, usage, sessionId } = await usageHost();
    try {
      const base = { sessionId, agentId: "default", completionTokens: 0 };
      usage.record({ ...base, providerId: "p-a", model: "gpt-4o", promptTokens: 1_000_000 }); // $2.50
      usage.record({ ...base, providerId: "p-b", model: "gpt-4o-mini", promptTokens: 1_000_000 }); // $0.15
      usage.record({ ...base, providerId: "p-c", model: "gpt-4o", promptTokens: 500_000 }); // $1.25

      const body = await readUsage(app, "?groupBy=provider");

      expect(body.groupBy).toBe("provider");
      // 金额降序：用户打开这一块问的是"谁最贵"
      expect(body.byProvider.map((g) => g.providerId)).toEqual(["p-a", "p-c", "p-b"]);
      expect(body.byProvider.map((g) => g.costUsd)).toEqual([2.5, 1.25, 0.15]);

      // groups 是 byProvider 的镜像：同一次请求里两张表不能各排各的、各算各的
      expect(body.groups).toHaveLength(body.byProvider.length);
      body.groups.forEach((group, index) => {
        const provider = body.byProvider[index];
        expect(provider).toBeDefined();
        expect(group.key).toBe(provider?.providerId);
        expect(group.label).toBe(provider?.providerName);
        expect(group.promptTokens).toBe(provider?.promptTokens);
        expect(group.completionTokens).toBe(provider?.completionTokens);
        expect(group.totalTokens).toBe(provider?.totalTokens);
        expect(group.costUsd).toBe(provider?.costUsd);
      });

      // 这一组没有未知价的模型，两条口径必须对得上：分组之和 = 页头总数
      expect(body.byProvider.reduce((sum, g) => sum + g.totalTokens, 0)).toBe(body.total.totalTokens);
      expect(body.byProvider.reduce((sum, g) => sum + g.costUsd, 0)).toBeCloseTo(body.total.costUsd, 5);
    } finally {
      db.close();
    }
  });

  it("groupBy 写坏值 → 400 VALIDATION_FAILED：悄悄退回默认值会给出一个错的分组", async () => {
    const { app, db } = await usageHost();
    try {
      // 大小写、多余空格也算坏值：枚举就是枚举，猜用户想要什么只会让同一串 URL 时好时坏
      for (const bad of ["color", "PROVIDER", "provider "]) {
        const res = await app.request("/v1/usage?groupBy=" + encodeURIComponent(bad), { headers: auth });
        expect(res.status).toBe(400);
        const problem = Problem.parse(await res.json());
        expect(problem.code).toBe("VALIDATION_FAILED");
        expect(problem.status).toBe(400);
        expect(problem.retryable).toBe(false);
        // detail 要说出错的是哪个参数，否则用户只能去猜
        expect(problem.detail).toContain("groupBy");
      }
    } finally {
      db.close();
    }
  });

  it("价表里没有的模型：该组 estimated=false、金额按默认中档估（与页头同一套），行序仍按金额降序", async () => {
    const { app, db, usage, sessionId } = await usageHost();
    try {
      const base = { sessionId, agentId: "default", completionTokens: 0 };
      // 已知价，但量很小（$0.25）：它是唯一能给准数的
      usage.record({ ...base, providerId: "p-known", model: "gpt-4o", promptTokens: 100_000 });
      // 未知价，量是上面的 60 倍：按默认档猜出来的"确定金额"不许拿来比大小
      for (let i = 0; i < 3; i += 1) {
        usage.record({
          ...base,
          providerId: "p-unknown",
          model: "self-hosted-llama-3-70b",
          promptTokens: 5_000_000,
        });
      }

      const body = await readUsage(app);
      const known = body.byProvider.find((g) => g.providerId === "p-known");
      const unknown = body.byProvider.find((g) => g.providerId === "p-unknown");

      expect(known?.estimated).toBe(true);
      expect(known?.costUsd).toBe(0.25);
      expect(unknown?.estimated).toBe(false);
      /*
       * 金额照给（按默认中档价估），**不归零**。
       *
       * 归零那一版会造成一个自相矛盾的界面：页头「总计」把未知价算进去（>0），
       * 而按网关这张表整行是 0，"各组加起来"永远对不上页头——用户会以为有一笔账没记上。
       * 不确定性由 `estimated=false` + 界面上的星号表达，不用 0 表达。
       */
      const guessed = estimateCost({
        model: "self-hosted-llama-3-70b",
        promptTokens: 15_000_000,
        completionTokens: 0,
      });
      expect(unknown?.costUsd).toBeCloseTo(guessed, 5);
      expect(unknown?.totalTokens).toBe(15_000_000);
      expect(unknown?.requests).toBe(3);

      /*
       * 行序按金额降序：未知价那组大 60 倍，估出来的钱也就更多，所以它排**前面**。
       * （以前"未知价沉底"是为了把"没有数"的行放到最后；现在每组都有数，
       * 那张表就是"谁最贵"，按金额排才对。）
       */
      expect(body.byProvider.map((g) => g.providerId)).toEqual(["p-unknown", "p-known"]);

      // 一致性：各组之和 = 页头总数（这次修改就是为了这一条）
      const groupSum = body.byProvider.reduce((sum, g) => sum + g.costUsd, 0);
      expect(body.total.costUsd).toBeCloseTo(groupSum, 5);
      expect(body.total.costUsd).toBeCloseTo(0.25 + guessed, 5);
      // 第 393 行以前钉的是"各组之和只有 0.25"（= 那处不一致的现场证据）；现在它等于总数
      expect(groupSum).toBeCloseTo(0.25 + guessed, 5);
    } finally {
      db.close();
    }
  });

  it("三种特殊来源各有各的说法：未记录 / 升级前未区分 / 已删除，且都不编造 id", async () => {
    const { app, db, usage, sessionId, model } = await usageHost();
    try {
      // 真在配置里的网关：名字必须来自配置。少了这一行，"已删除的网关"兜底怎么写都能过
      const registered = model.createProvider({
        name: "自建网关",
        baseURL: "http://127.0.0.1:9/v1",
        model: "gpt-4o",
        apiKey: "test-key",
      });
      const base = { sessionId, agentId: "default", model: "gpt-4o-mini", completionTokens: 0 };
      usage.record({ ...base, providerId: registered.id, promptTokens: 400_000 });
      usage.record({ ...base, providerId: null, promptTokens: 300_000 });
      usage.record({ ...base, providerId: "gateway", promptTokens: 200_000 });
      usage.record({ ...base, providerId: "0b0f-已删掉的网关", promptTokens: 100_000 });

      const body = await readUsage(app);
      const nameOf = new Map(body.byProvider.map((g) => [g.providerId, g.providerName]));

      expect(nameOf.get(registered.id)).toBe("自建网关");
      // 早期没有 provider_id 的行：不编一个网关名出来
      expect(UNKNOWN_PROVIDER_LABEL).toBe("未记录网关");
      expect(nameOf.get(null)).toBe("未记录网关");
      // 这一版之前 provider_id 写死成 "gateway"：不是被删了，是那会儿还没区分
      expect(nameOf.get("gateway")).toBe("升级前未区分");
      // 真删掉的网关：给一句人话，不甩一串 uuid
      expect(nameOf.get("0b0f-已删掉的网关")).toBe("已删除的网关");

      // 四行而不是一行：来源不同的钱不能合并成"某个网关"
      expect(body.byProvider).toHaveLength(4);
      // id 原样保留：null 不变 "unknown"，"gateway" 不被改写成某个真网关
      expect(body.byProvider.find((g) => g.providerName === "升级前未区分")?.providerId).toBe("gateway");
      expect(body.byProvider.find((g) => g.providerName === "未记录网关")?.providerId).toBeNull();
    } finally {
      db.close();
    }
  });

  it("同一个网关跑过两个模型：仍是一行（代表模型 = 用量大的那个），钱按两档单价分别折算后相加", async () => {
    const { app, db, usage, sessionId } = await usageHost();
    try {
      const base = { sessionId, agentId: "default", providerId: "p-mixed", completionTokens: 0 };
      usage.record({ ...base, model: "gpt-4o", promptTokens: 1_000_000 });
      usage.record({ ...base, model: "gpt-4o", promptTokens: 1_000_000 });
      usage.record({ ...base, model: "gpt-4o-mini", promptTokens: 200_000 });

      const body = await readUsage(app, "?groupBy=provider");
      const rows = body.byProvider.filter((g) => g.providerId === "p-mixed");

      // 一个网关一行：用户问的是"这家网关花了多少"，拆成两行又得自己加
      expect(rows).toHaveLength(1);
      const merged = rows[0];
      // model 只是代表：这一组里请求数最多的那个（2 轮 > 1 轮），不是全部
      expect(merged?.model).toBe("gpt-4o");
      expect(merged?.requests).toBe(3);
      expect(merged?.totalTokens).toBe(2_200_000);
      // 钱不能拿代表模型乘总量（2.2M × $2.5/1M = $5.50，会把 mini 那部分算贵一倍多）：
      // gpt-4o 的 2M 按 $2.50/1M、mini 的 0.2M 按 $0.15/1M 分别折算再相加 = $5.03
      expect(merged?.costUsd).toBe(5.03);
      expect(merged?.estimated).toBe(true);
      // 按网关这张表就是这一行：同一次请求里两张表不能一个合并一个不合并
      expect(body.groups).toHaveLength(1);
      expect(body.groups[0]?.key).toBe("p-mixed");
      expect(body.groups[0]?.costUsd).toBe(5.03);
    } finally {
      db.close();
    }
  });

  it("同一个网关里混着未知价模型：金额照给（含默认中档估算）并标 estimated=false，各组之和仍等于页头总数", async () => {
    const { app, db, usage, sessionId } = await usageHost();
    try {
      const base = { sessionId, agentId: "default", providerId: "p-partial", completionTokens: 0 };
      usage.record({ ...base, model: "gpt-4o", promptTokens: 1_000_000 }); // 这一笔是确定的 $2.50
      usage.record({ ...base, model: "definitely-not-in-price-table", promptTokens: 3_000_000 });

      const body = await readUsage(app);
      const partial = body.byProvider.find((g) => g.providerId === "p-partial");
      /*
       * 这里曾经断言"整行不给金额（costUsd 0）"。那条断言把一个自相矛盾的界面钉住了：
       * 页头总计把未知价按默认中档价算进去（> 0），而按网关那张表整行归 0，
       * 于是"各组加起来"永远对不上页头——用户会以为有一笔账没记上。
       *
       * 现在两边同一套估算：金额照给，`estimated` 只表达"这数里含估的"，
       * 界面在数字后打星号并解释一句。**分组是同一个总数的另一种切法，加起来必须对得上。**
       */
      expect(partial?.estimated).toBe(false);
      expect(partial?.totalTokens).toBe(4_000_000);
      // 至少把确定的那 $2.50 算进去了，且因为含估算而比它大
      expect(partial?.costUsd).toBeGreaterThanOrEqual(2.5);
      // 关键一致性：分组之和 = 页头总数（这条是这次修改的目的）
      const groupSum = body.byProvider.reduce((sum, g) => sum + g.costUsd, 0);
      expect(groupSum).toBeCloseTo(body.total.costUsd, 2);
    } finally {
      db.close();
    }
  });

  it("taskId 过滤对 byProvider 同样生效：别的任务那 900 万不会被算进来", async () => {
    const { app, db, usage, sessionId } = await usageHost();
    try {
      const base = { sessionId, agentId: "default", model: "gpt-4o", completionTokens: 0 };
      usage.record({ ...base, providerId: "p-task", promptTokens: 1_000_000, taskId: "task-1" });
      usage.record({ ...base, providerId: "p-other", promptTokens: 9_000_000 });

      // 不管分组口径是 day 还是 provider，byProvider 与 total 都得是同一批行
      for (const query of ["?taskId=task-1", "?taskId=task-1&groupBy=provider"]) {
        const body = await readUsage(app, query);
        expect(body.byProvider.map((g) => g.providerId)).toEqual(["p-task"]);
        expect(body.byProvider[0]?.totalTokens).toBe(1_000_000);
        expect(body.total.totalTokens).toBe(1_000_000);
        expect(body.groups.reduce((sum, g) => sum + g.totalTokens, 0)).toBe(1_000_000);
      }

      // 不带 taskId = 全部：那 900 万还在，说明上面少的是被过滤掉的，不是丢了
      const all = await readUsage(app);
      expect(all.byProvider).toHaveLength(2);
      expect(all.total.totalTokens).toBe(10_000_000);
    } finally {
      db.close();
    }
  });
});
