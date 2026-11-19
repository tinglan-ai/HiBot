import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  createAgentsRepo,
  createGroupSummariesRepo,
  createMessagesRepo,
  createSessionsRepo,
  defaultMigrationsDir,
  migrate,
  openDb,
} from "@hibot/store";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import {
  SUMMARY_MOCK_REPLY,
  SUMMARY_POINT_MAX_CHARS,
  SUMMARY_SYSTEM_PROMPT,
  SUMMARY_TEXT_MAX_CHARS,
  buildTranscript,
  createSummaryMockProvider,
  messageText,
  messySummaryReply,
  parseSummaryOutput,
  summarizeInstruction,
} from "../src/group-summary.js";
import { TOO_FEW_MESSAGES, createGroupSummaryRoutes } from "../src/routes/group-summary.js";
import { startHost } from "../src/index.js";

/**
 * 群聊摘要（M3）。
 *
 * 纯逻辑（拼上下文、解析、降级）是主要篇幅：模型的回话是不可控输入，
 * 所有"它没按约定回"的分支都得在这里走一遍。
 * 接口那一组用真 sqlite + 假 provider，证明的是"读、生成、覆盖、新鲜度"四件事
 * 在库上确实成立——而不是只有内存里的一对象。
 */

/** 直接回一段文本的假网关 */
function textProvider(reply: string): LlmProvider {
  return {
    id: "fake",
    async *chat(): AsyncGenerator<LlmEvent, void, void> {
      yield { type: "text_delta", text: reply };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

/** 一开口就报错的假网关（错误信息里带一段假密钥，验证回帖会擦掉） */
function brokenProvider(): LlmProvider {
  return {
    id: "fake",
    async *chat(): AsyncGenerator<LlmEvent, void, void> {
      yield { type: "error", code: "gateway_failed", message: "网关挂了：Bearer sk-abcdef123456", retryable: true };
    },
  };
}

function setup(
  options: { provider?: LlmProvider | null } = {},
) {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const agents = createAgentsRepo(db);
  const primary = agents.ensureDefault();
  const second = agents.create({ name: "小周" });
  const sessions = createSessionsRepo(db);
  const messages = createMessagesRepo(db);
  const summaries = createGroupSummariesRepo(db);
  const group = sessions.create({ agentId: primary.id, participantIds: [second.id] });
  const solo = sessions.create({ agentId: primary.id });
  const provider = options.provider === undefined ? textProvider('{"text":"一句话","points":["要点"]}') : options.provider;

  const routes = new Hono();
  routes.route(
    "/",
    createGroupSummaryRoutes({
      sessions,
      messages,
      agents,
      summaries,
      pickModel: () => (provider === null ? null : { provider, model: "mock-model" }),
    }),
  );

  /** 往会话里追加一条带正文的消息，返回它的 seq */
  function say(
    sessionId: string,
    role: "user" | "assistant" | "system",
    text: string,
    authorAgentId: string | null = null,
  ): number {
    const { message } = messages.append({ sessionId, role, authorAgentId });
    if (text !== "") messages.appendPart({ messageId: message.id, kind: "text", content: text });
    return message.seq;
  }

  return { db, agents, primary, second, sessions, messages, summaries, group, solo, routes, say };
}

const get = (routes: Hono, sessionId: string) => routes.request(`/v1/sessions/${sessionId}/summary`);
const post = (routes: Hono, sessionId: string) =>
  routes.request(`/v1/sessions/${sessionId}/summary`, { method: "POST" });

/** Problem Details 里给用户看的那句话 */
const detailOf = async (res: Response): Promise<string> =>
  ((await res.json()) as { detail: string }).detail;

describe("拼上下文：谁说了什么", () => {
  it("用户是「你」，助手署自己的名字，系统提示单独标出来", () => {
    expect(
      buildTranscript([
        { role: "user", authorName: null, text: "周五交周报" },
        { role: "assistant", authorName: "小周", text: "我记一下" },
        { role: "system", authorName: null, text: "老李加入群聊" },
      ]),
    ).toBe("你：周五交周报\n小周：我记一下\n（系统）：老李加入群聊");
  });

  it("没字的整行跳过：只有工具卡的消息不该占一行空白", () => {
    expect(
      buildTranscript([
        { role: "assistant", authorName: "小周", text: "   " },
        { role: "user", authorName: null, text: "在吗" },
      ]),
    ).toBe("你：在吗");
  });

  it("只取 text 片段：reasoning 与工具卡不是'谁说了什么'", () => {
    expect(
      messageText([
        { kind: "reasoning", content: "想想" },
        { kind: "text", content: "结论是这样" },
        { kind: "tool_call", content: '{"cmd":"ls"}' },
      ]),
    ).toBe("结论是这样");
  });

  it("超长单条截断并标 …，不会把一整段日志塞进上下文", () => {
    const line = buildTranscript([{ role: "user", authorName: null, text: "字".repeat(600) }]);
    expect(line.endsWith("…")).toBe(true);
    expect(Array.from(line)).toHaveLength("你：".length + 500 + 1);
  });

  it("指令里带着记录本体", () => {
    expect(summarizeInstruction("你：周五交周报")).toContain("你：周五交周报");
  });
});

/**
 * 模型的回话是不可控输入，这里把"真网关常见的乱法"逐种钉住。
 *
 * 每种形态都只有一条路径（见 parseSummaryOutput 的两步：先找 JSON，再归一化），
 * 所以每个用例的期望就是"用户会看到什么"：要么是一句话 + 要点，要么是原话（降级）。
 */
describe("解析模型输出：先找 JSON，再归一化，找不到才降级", () => {
  it("严格 JSON：一句话 + 要点", () => {
    expect(parseSummaryOutput('{"text":"定了周报","points":["周五交","补测试"]}')).toEqual({
      text: "定了周报",
      points: ["周五交", "补测试"],
      degraded: false,
    });
  });

  it("包着代码块也能读（模型很爱这么回）", () => {
    expect(parseSummaryOutput('\u0060\u0060\u0060json\n{"text":"一句话","points":[]}\n\u0060\u0060\u0060')).toMatchObject({
      text: "一句话",
      degraded: false,
    });
  });

  it("回了一段散文：整段当总述、要点为空、标 degraded", () => {
    const parsed = parseSummaryOutput("这个群主要在定周五的周报，还提了要补测试。");
    expect(parsed).toEqual({
      text: "这个群主要在定周五的周报，还提了要补测试。",
      points: [],
      degraded: true,
    });
  });

  it("JSON 前后带寒暄：照样读出结构，寒暄不进口径", () => {
    expect(
      parseSummaryOutput('好的，以下是摘要：\n{"text":"定了周报","points":["周五交"]}\n希望有帮助！'),
    ).toEqual({ text: "定了周报", points: ["周五交"], degraded: false });
  });

  it("字段名抄成 summary / bullets：按同一套规则归一化", () => {
    expect(parseSummaryOutput('{"summary":"定了周报","bullets":["周五交","补测试"]}')).toEqual({
      text: "定了周报",
      points: ["周五交", "补测试"],
      degraded: false,
    });
  });

  it("points 是一整段换行文本：按行拆开，自带的列表符号剥掉", () => {
    // 注意：下面 JSON 里的换行是字符串里的 \n 转义，不是源码换行
    expect(parseSummaryOutput('{"text":"定了周报","points":"周五交周报\\n- 回复要顺手补上测试"}')).toEqual({
      text: "定了周报",
      points: ["周五交周报", "回复要顺手补上测试"],
      degraded: false,
    });
    // 带序号的写法同样剥掉，别画出"1. 1. 要点"
    expect(parseSummaryOutput('{"text":"x","points":"1. 甲\\n2) 乙"}').points).toEqual(["甲", "乙"]);
  });

  it("顶层是数组：等价于只有要点，第一条抬成一句话", () => {
    expect(parseSummaryOutput('["定了周报","周五交","补测试"]')).toEqual({
      text: "定了周报",
      points: ["周五交", "补测试"],
      degraded: false,
    });
  });

  it("只有 text 没有 points：接受，界面只显示那句话", () => {
    expect(parseSummaryOutput('{"text":"定了周报"}')).toEqual({
      text: "定了周报",
      points: [],
      degraded: false,
    });
  });

  it("只有 points 没有 text：第一点当总述，其余留作要点（同一句话不显示两次）", () => {
    expect(parseSummaryOutput('{"points":["定了周报","周五交"]}')).toEqual({
      text: "定了周报",
      points: ["周五交"],
      degraded: false,
    });
  });

  it("只有一条要点：它就是那句话，要点留空", () => {
    expect(parseSummaryOutput('{"points":["定了周报"]}')).toEqual({
      text: "定了周报",
      points: [],
      degraded: false,
    });
  });

  it("字符串里带花括号与转义引号：不在中间截断", () => {
    expect(parseSummaryOutput('{"text":"配置形如 {\\"a\\":1}，别改","points":[]}')).toMatchObject({
      text: '配置形如 {"a":1}，别改',
      degraded: false,
    });
  });

  it("空对象：什么都没总结出来 → 降级，原话当总述", () => {
    expect(parseSummaryOutput("{}")).toEqual({ text: "{}", points: [], degraded: true });
  });

  it("JSON 值的形状不对（数字数组 / 字符串 / null / 数字 text）：降级而不是抛错", () => {
    expect(parseSummaryOutput("[1,2]")).toEqual({ text: "[1,2]", points: [], degraded: true });
    expect(parseSummaryOutput('"好的"')).toEqual({ text: '"好的"', points: [], degraded: true });
    expect(parseSummaryOutput("null")).toEqual({ text: "null", points: [], degraded: true });
    expect(parseSummaryOutput('{"text":42,"points":[]}')).toEqual({
      text: '{"text":42,"points":[]}',
      points: [],
      degraded: true,
    });
  });

  it("括号配不平（JSON 被截断）：降级而不是抛错", () => {
    expect(parseSummaryOutput('{"text":"被截断了')).toEqual({
      text: '{"text":"被截断了',
      points: [],
      degraded: true,
    });
  });

  it("要点里的空串与非字符串被丢掉，最多留 5 条", () => {
    const parsed = parseSummaryOutput(
      JSON.stringify({ text: "x", points: ["a", "", "  ", 42, "b", "c", "d", "e", "f"] }),
    );
    expect(parsed.points).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("超长一句话：截到 200 字并标 …（降级那条路也截）", () => {
    const text = parseSummaryOutput(JSON.stringify({ text: "字".repeat(5000) })).text;
    expect(Array.from(text)).toHaveLength(SUMMARY_TEXT_MAX_CHARS + 1);
    expect(text.endsWith("…")).toBe(true);

    const degraded = parseSummaryOutput("字".repeat(5000));
    expect(degraded.degraded).toBe(true);
    expect(Array.from(degraded.text)).toHaveLength(SUMMARY_TEXT_MAX_CHARS + 1);
  });

  it("要点 50 条只留 5 条；单条 5000 字截到 120 字", () => {
    const many = Array.from({ length: 50 }, (_, i) => `要点${i}`);
    const capped = parseSummaryOutput(JSON.stringify({ text: "x", points: many }));
    expect(capped.points).toEqual(["要点0", "要点1", "要点2", "要点3", "要点4"]);

    const long = parseSummaryOutput(JSON.stringify({ text: "x", points: ["字".repeat(5000)] }));
    const first = long.points[0] ?? "";
    expect(Array.from(first)).toHaveLength(SUMMARY_POINT_MAX_CHARS + 1);
    expect(first.endsWith("…")).toBe(true);
  });

  it("全角标点与中英混排：原样照收，一个字符都不改", () => {
    const text = "定了：周五交周报（顺带补测试）。";
    const points = ["要点一：补测试！", "Deadline：周五"];
    expect(parseSummaryOutput(JSON.stringify({ text, points }))).toEqual({
      text,
      points,
      degraded: false,
    });
  });
});

describe("接口：读、生成、覆盖、新鲜度", () => {
  it("还没总结过：summary 为 null，不是 404", async () => {
    const { routes, group, db } = setup();
    const res = await get(routes, group.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: null, staleCount: 0 });
    db.close();
  });

  it("会话不存在：404 且说清原因", async () => {
    const { routes, db } = setup();
    const res = await get(routes, "nope");
    expect(res.status).toBe(404);
    expect(await detailOf(res)).toContain("会话不存在");
    db.close();
  });

  it("单聊不能总结：400 并说明单聊没有群摘要", async () => {
    const { routes, solo, say, db } = setup();
    say(solo.id, "user", "a");
    say(solo.id, "assistant", "b");
    say(solo.id, "user", "c");
    const res = await post(routes, solo.id);
    expect(res.status).toBe(400);
    expect(await detailOf(res)).toContain("群聊");
    db.close();
  });

  it("还没聊起来：消息不足 3 条时 400，并给出那句人话", async () => {
    const { routes, group, say, db } = setup();
    say(group.id, "user", "在吗");
    say(group.id, "assistant", "在");
    const res = await post(routes, group.id);
    expect(res.status).toBe(400);
    expect(await detailOf(res)).toBe(TOO_FEW_MESSAGES);
    db.close();
  });

  it("生成：一句话 + 要点落库，coveredSeq 是本次读到的最新一条", async () => {
    const { routes, group, say, summaries, db } = setup();
    say(group.id, "user", "周五交周报");
    say(group.id, "assistant", "好", undefined);
    const lastSeq = say(group.id, "user", "记得补测试");

    const res = await post(routes, group.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { text: string; points: string[]; coveredSeq: number; degraded: boolean; model: string };
      staleCount: number;
    };
    expect(body.summary).toMatchObject({
      text: "一句话",
      points: ["要点"],
      coveredSeq: lastSeq,
      degraded: false,
      model: "mock-model",
    });
    // 刚生成 = 已覆盖到最新
    expect(body.staleCount).toBe(0);
    expect(summaries.get(group.id)?.points).toEqual(["要点"]);
    db.close();
  });

  it("重复生成只留一行：覆盖而不是追加", async () => {
    const { routes, group, say, db } = setup();
    say(group.id, "user", "a");
    say(group.id, "assistant", "b");
    say(group.id, "user", "c");
    await post(routes, group.id);
    await post(routes, group.id);
    const count = (db.prepare("SELECT COUNT(*) AS n FROM group_summaries").get() as { n: number }).n;
    expect(count).toBe(1);
    db.close();
  });

  it("之后又来新消息：GET 的 staleCount 就是新的条数，重新生成后归零", async () => {
    const { routes, group, say, db } = setup();
    say(group.id, "user", "a");
    say(group.id, "assistant", "b");
    say(group.id, "user", "c");
    await post(routes, group.id);

    say(group.id, "user", "还有一件事");
    say(group.id, "assistant", "说");
    const stale = (await (await get(routes, group.id)).json()) as { staleCount: number };
    expect(stale.staleCount).toBe(2);

    const after = (await (await post(routes, group.id)).json()) as { staleCount: number };
    expect(after.staleCount).toBe(0);
    db.close();
  });

  it("模型没按 JSON 回：照样 200，degraded 为 true、要点为空", async () => {
    const { routes, group, say, db } = setup({ provider: textProvider("大家在定周五的周报。") });
    say(group.id, "user", "a");
    say(group.id, "assistant", "b");
    say(group.id, "user", "c");
    const res = await post(routes, group.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summary: { text: string; points: string[]; degraded: boolean } };
    expect(body.summary).toMatchObject({ text: "大家在定周五的周报。", points: [], degraded: true });
    db.close();
  });

  it("模型回的是裹着寒暄、points 写成字符串的 JSON：存下的仍是一句话 + 要点", async () => {
    const { routes, group, say, db } = setup({ provider: textProvider(messySummaryReply(1)) });
    say(group.id, "user", "周五交周报");
    say(group.id, "assistant", "好");
    say(group.id, "user", "记得补测试");
    const res = await post(routes, group.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { text: string; points: string[]; degraded: boolean };
    };
    expect(body.summary).toMatchObject({
      text: "第 1 次：这个群在定周五的周报，顺带提醒补测试。",
      points: ["周五交周报", "回复要顺手补上测试"],
      degraded: false,
    });
    db.close();
  });

  it("网关报错：502 且把密钥痕迹擦掉，一句摘要都没落库", async () => {
    const { routes, group, say, summaries, db } = setup({ provider: brokenProvider() });
    say(group.id, "user", "a");
    say(group.id, "assistant", "b");
    say(group.id, "user", "c");
    const res = await post(routes, group.id);
    expect(res.status).toBe(502);
    const detail = ((await res.json()) as { detail: string }).detail;
    expect(detail).toContain("摘要没生成出来");
    expect(detail).not.toContain("sk-abcdef123456");
    expect(summaries.get(group.id)).toBeNull();
    db.close();
  });

  it("没配模型：409 而不是 500，用户知道该去哪儿配", async () => {
    const { routes, group, say, db } = setup({ provider: null });
    say(group.id, "user", "a");
    say(group.id, "assistant", "b");
    say(group.id, "user", "c");
    const res = await post(routes, group.id);
    expect(res.status).toBe(409);
    expect(await detailOf(res)).toContain("设置");
    db.close();
  });
});

describe("真宿主上的接线", () => {
  /*
   * 这条用例证明的是**挂载位置**，不是业务分支：
   * 摘要接口会花掉用户的模型额度，必须和其它 /v1 端点走同一道令牌闸。
   * Hono 按注册顺序跑处理函数——路由挂在鉴权中间件之前的话，处理器先跑完，
   * 中间件根本没机会拦（实测无令牌能拿到 200）。真起一个宿主才能证到这件事，
   * 在裸 Hono 上挂路由则永远是 200。
   */
  it("摘要接口挂在鉴权之后：没令牌 401，带令牌能读", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-group-summary-"));
    const host = await startHost({
      dataDir,
      token: "summary-token",
      logLevel: "silent",
      provider: textProvider('{"text":"x","points":[]}'),
    });
    const headers = { authorization: "Bearer summary-token", "content-type": "application/json" };
    try {
      const anonymous = await fetch(`${host.origin}/v1/sessions/whatever/summary`);
      expect(anonymous.status).toBe(401);

      const created = await fetch(`${host.origin}/v1/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ agentId: "default" }),
      });
      const { session } = (await created.json()) as { session: { id: string } };

      // 挂上了（挂不上是 404）；还没总结过 → summary 为 null
      const res = await fetch(`${host.origin}/v1/sessions/${session.id}/summary`, { headers });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ summary: null, staleCount: 0 });
    } finally {
      await host.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("E2E 用的假模型", () => {
  it("认出摘要请求回固定 JSON，其它请求交给底层 provider", async () => {
    const inner = textProvider("收到：你好");
    const mock = createSummaryMockProvider(inner);

    const collect = async (messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: string }>) => {
      let text = "";
      for await (const event of mock.chat({ messages, model: "m" })) {
        if (event.type === "text_delta") text += event.text;
      }
      return text;
    };

    expect(await collect([{ role: "system", content: SUMMARY_SYSTEM_PROMPT }])).toBe(
      JSON.stringify(SUMMARY_MOCK_REPLY),
    );
    expect(await collect([{ role: "user", content: "你好" }])).toBe("收到：你好");
  });

});

/*
 * E2E 的那两条用例靠这个开关把两种"不听话"的模型回话灌进真进程：
 * messy 证明归一化（一句话 + 要点），prose 证明降级那条路（原话 + 格式没对上）。
 * 调用序号是要让"连点两次有没有叠出两次模型调用"变成看得见的东西——
 * 真叠了两次，面板上写的就是"第 2 次"。
 */

/** 对着假模型发一次摘要请求，收下它吐的文本 */
async function askSummary(mock: LlmProvider): Promise<string> {
  let text = "";
  for await (const event of mock.chat({
    messages: [{ role: "system", content: SUMMARY_SYSTEM_PROMPT }],
    model: "m",
  })) {
    if (event.type === "text_delta") text += event.text;
  }
  return text;
}

describe("E2E 用的假模型的另外两种回话形态", () => {
  it("HIBOT_MOCK_SUMMARY_STYLE=messy：回寒暄 + 代码块 + 字符串要点，并带调用序号", async () => {
    process.env["HIBOT_MOCK_SUMMARY_STYLE"] = "messy";
    try {
      const mock = createSummaryMockProvider(textProvider("收到"));
      const first = await askSummary(mock);
      expect(first).toContain("好的，以下是我整理的摘要");
      expect(first).toContain('```json');
      expect(await askSummary(mock)).toContain("第 2 次");
      expect(parseSummaryOutput(await askSummary(mock))).toMatchObject({
        text: "第 3 次：这个群在定周五的周报，顺带提醒补测试。",
        points: ["周五交周报", "回复要顺手补上测试"],
        degraded: false,
      });
    } finally {
      delete process.env["HIBOT_MOCK_SUMMARY_STYLE"];
    }
  });

  it("HIBOT_MOCK_SUMMARY_STYLE=prose：回一段散文，走降级那条路", async () => {
    process.env["HIBOT_MOCK_SUMMARY_STYLE"] = "prose";
    try {
      const mock = createSummaryMockProvider(textProvider("收到"));
      const reply = await askSummary(mock);
      expect(reply).not.toContain("{");
      expect(parseSummaryOutput(reply)).toEqual({
        text: reply,
        points: [],
        degraded: true,
      });
    } finally {
      delete process.env["HIBOT_MOCK_SUMMARY_STYLE"];
    }
  });
});
