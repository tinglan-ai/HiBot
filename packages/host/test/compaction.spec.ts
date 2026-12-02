import { describe, expect, it } from "vitest";
import { MessagePartUpdated } from "@hibot/protocol";
import type { ChatRequest, LlmEvent, LlmProvider } from "@hibot/llm";
import type { ModelRuntime } from "../src/model-runtime.js";
import { buildOriginalPayload, compactContext, compactionPrompt, estimatePromptTokens, planCompaction } from "../src/compaction.js";
import { auth, createSession, makeHost } from "./helpers.js";

const message = (seq: number, role: "user" | "assistant", text: string) => ({
  seq,
  role,
  parts: [{ kind: "text", content: text }],
});

const identified = (seq: number, role: "user" | "assistant", text: string) => ({ ...message(seq, role, text), id: `m${seq}` });

describe("上下文压缩", () => {
  it("使用最近三次 input_tokens 的中位数", () => {
    expect(estimatePromptTokens([900, 2_000, 1_100, 99])).toBe(1_100);
    expect(estimatePromptTokens([900, 1_100])).toBe(1_000);
  });

  it("超过 45% 才触发，刚好 45% 不触发", () => {
    const messages = [message(1, "user", "第一轮说过的事"), message(2, "assistant", "记住了"), ...Array.from({ length: 24 }, (_, index) => message(index + 3, index % 2 === 0 ? "user" : "assistant", "旧内容"))];
    expect(planCompaction({ messages, recentInputTokens: [45_000, 45_000, 45_000], contextWindowTokens: 100_000 }).shouldCompact).toBe(false);
    expect(planCompaction({ messages, recentInputTokens: [45_001, 45_001, 45_001], contextWindowTokens: 100_000 }).shouldCompact).toBe(true);
  });

  it("只折叠最近 N 轮之外，最近消息原样保留", () => {
    const messages = Array.from({ length: 10 }, (_, index) => message(index + 1, index % 2 === 0 ? "user" : "assistant", `消息 ${index + 1}`));
    const plan = planCompaction({ messages, recentInputTokens: [60_000, 60_000, 60_000], contextWindowTokens: 100_000, recentTurns: 2 });
    expect(plan.folded.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(plan.recent.map((item) => item.seq)).toEqual([7, 8, 9, 10]);
  });

  it("摘要提示包含第一轮关键信息", () => {
    const prompt = compactionPrompt([message(1, "user", "第一轮说过：项目代号是青松，不能泄露密钥"), message(2, "assistant", "记住了")]);
    expect(prompt).toContain("项目代号是青松");
    expect(prompt).toContain("不能泄露密钥");
  });

  const previous = { summary: "已编辑的第一层", foldedCount: 2, level: 1, coversFromSeq: 1, coversToSeq: 2 };
  const layeredInput = {
    messages: [message(1, "user", "旧原文一"), message(2, "assistant", "旧原文二"), message(3, "user", "新增原文"), message(4, "user", "最近输入"), message(5, "assistant", "最近回复")],
    recentInputTokens: [60_000, 60_000, 60_000], contextWindowTokens: 100_000, recentTurns: 1,
  };

  it("首次压缩生成第 1 层并覆盖全部折叠原文", async () => {
    const result = await compactContext({ ...layeredInput, summarize: async (prompt) => {
      expect(prompt).toMatch(/旧原文一[\s\S]*旧原文二[\s\S]*新增原文/);
      return "第一层";
    } });
    expect(result.payload).toEqual({ summary: "第一层", level: 1, foldedCount: 3, coversFromSeq: 1, coversToSeq: 3 });
  });

  it("再次压缩合并旧摘要与新增原文，覆盖范围延伸到第 2 层", async () => {
    const result = await compactContext({ ...layeredInput, previous, summarize: async (prompt) => {
      expect(prompt).toContain(previous.summary);
      expect(prompt).toContain("新增原文");
      expect(prompt).not.toContain("旧原文");
      return "第二层";
    } });
    expect(result.payload).toEqual({ ...previous, summary: "第二层", level: 2, foldedCount: 3, coversToSeq: 3 });
  });

  it("跳过与既有覆盖范围重叠的 seq，包括覆盖上限本身", () => {
    const result = planCompaction({ ...layeredInput, coversToSeq: 2 });
    expect(result.folded.map((entry) => entry.seq)).toEqual([3]);
    expect(result.recent.map((entry) => entry.seq)).toEqual([4, 5]);
  });

  it("有旧摘要时明确要求在已有摘要基础上补充", () => {
    expect(compactionPrompt([], previous.summary)).toContain("这是已有摘要，请在其基础上补充");
  });
});

describe("压缩原文 payload", () => {
  it("原文与被折叠消息对得上，且按时间正序", () => {
    const folded = [identified(1, "user", "第一句"), identified(2, "assistant", "第二句"), identified(3, "user", "第三句")];
    const payload = buildOriginalPayload(folded);
    expect(payload.original).toEqual([
      { id: "m1", text: "第一句" },
      { id: "m2", text: "第二句" },
      { id: "m3", text: "第三句" },
    ]);
    expect(payload.originalTruncated).toBe(false);
    expect(payload.originalRedacted).toBe(false);
  });

  it("没有 id 时退回 seq 当标识", () => {
    expect(buildOriginalPayload([message(7, "user", "只有 seq")]).original).toEqual([{ id: "7", text: "只有 seq" }]);
  });

  it("超过条数上限时保留最近的若干条并标记截断", () => {
    const folded = Array.from({ length: 5 }, (_, index) => identified(index + 1, "user", `第 ${index + 1} 句`));
    const payload = buildOriginalPayload(folded, { maxItems: 2 });
    expect(payload.original.map((entry) => entry.id)).toEqual(["m4", "m5"]);
    expect(payload.originalTruncated).toBe(true);
  });

  it("超过字节上限时按 UTF-8 字节截断（中文按 3 字节算）", () => {
    const folded = [identified(1, "user", "中文五字"), identified(2, "user", "中文五字")];
    const payload = buildOriginalPayload(folded, { maxBytes: 15 });
    expect(payload.original).toEqual([{ id: "m2", text: "中文五字" }]);
    expect(payload.originalTruncated).toBe(true);
  });

  it("命中密钥判定的消息整条跳过并标记，不把密钥写进消息流", () => {
    // 假密钥用拼接构造：直接写字面量会被仓库的 secret-scan 当成真密钥（交接文档 §9.1 那次教训）。
    const fakeKey = ["sk", "e2e", "dummy", "0".repeat(24)].join("-");
    const folded = [identified(1, "user", `我的 key 是 ${fakeKey}`), identified(2, "assistant", "好的")];
    const payload = buildOriginalPayload(folded, { isSecret: (text) => text.includes("sk-") });
    expect(payload.original).toEqual([{ id: "m2", text: "好的" }]);
    expect(payload.originalRedacted).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(fakeKey);
  });

  it("空消息不进原文", () => {
    expect(buildOriginalPayload([identified(1, "user", "   ")]).original).toEqual([]);
  });
});

describe("压缩摘要模型选择", () => {
  it("摘要请求和用量记录都使用价格最低的模型", async () => {
    const requests: string[] = [];
    const provider = (id: string): LlmProvider => ({
      id,
      async *chat(request): AsyncGenerator<LlmEvent, void, void> {
        requests.push(request.model);
        yield { type: "text_delta", text: request.model === "deepseek-chat" ? "便宜模型摘要" : "主会话回复" };
        yield { type: "usage", inputTokens: 10, outputTokens: 2 };
        yield { type: "done", finishReason: "stop" };
      },
    });
    const expensive = provider("expensive-provider");
    const cheap = provider("cheap-provider");
    const model = {
      providers: () => ({
        providers: [
          { id: "expensive-provider", name: "贵价", baseURL: "https://expensive.invalid", model: "claude-opus-4", keyTail: "1111", configured: true, isDefault: true },
          { id: "cheap-provider", name: "低价", baseURL: "https://cheap.invalid", model: "deepseek-chat", keyTail: "2222", configured: true, isDefault: false },
        ],
      }),
      resolve: (agent?: { providerId?: string | null; model?: string | null }) => {
        if (agent?.providerId === "cheap-provider") return { provider: cheap, model: "deepseek-chat" };
        return { provider: expensive, model: "claude-opus-4" };
      },
    } as ModelRuntime;
    const host = makeHost({ provider: null, modelRuntime: model });
    const sessionId = await createSession(host.app);
    for (let index = 0; index < 26; index += 1) {
      const role = index % 2 === 0 ? "user" : "assistant";
      const row = host.messages.append({ sessionId, role });
      host.messages.appendPart({ messageId: row.message.id, kind: "text", content: `历史消息 ${index}` });
      if (role === "assistant") host.messages.markCompleted(row.message.id);
    }
    for (let index = 0; index < 3; index += 1) {
      host.usage.record({ sessionId, agentId: "default", providerId: "expensive-provider", model: "claude-opus-4", promptTokens: 60_000, completionTokens: 5 });
    }

    const before = host.usage.list().length;
    const response = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "继续", clientMessageId: "cheapest-compaction" }),
    });
    expect(response.status).toBe(200);
    expect(requests).toContain("deepseek-chat");
    expect(requests).toContain("claude-opus-4");
    const added = host.usage.list().slice(before);
    expect(added.find((row) => row.providerId === "cheap-provider")?.model).toBe("deepseek-chat");
    host.db.close();
  });
});

describe("会话摘要的编辑与投喂", () => {
  const originalPayload = {
    summary: "此前生成的摘要", foldedCount: 2, level: 1, coversFromSeq: 1, coversToSeq: 2,
    original: [{ id: "old", text: "已覆盖的原文" }], originalTruncated: false,
  };

  async function fixture(provider?: LlmProvider) {
    const host = makeHost(provider === undefined ? {} : { provider });
    const sessionId = await createSession(host.app);
    const { messages } = host;
    const user = messages.append({ sessionId, role: "user" }).message;
    const text = messages.appendPart({ messageId: user.id, kind: "text", content: "已覆盖的原文" });
    messages.append({ sessionId, role: "assistant" });
    const carrier = messages.append({ sessionId, role: "assistant" }).message;
    const part = messages.appendPart({ messageId: carrier.id, kind: "compaction", content: JSON.stringify(originalPayload) });
    messages.markCompleted(carrier.id);
    const edit = (summary: string, target = part.id, session = sessionId) => host.app.request(
      `/v1/sessions/${session}/parts/${target}/compaction`,
      { method: "PUT", headers: auth, body: JSON.stringify({ summary }) },
    );
    const send = (clientMessageId: string) => host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST", headers: auth, body: JSON.stringify({ text: "继续", clientMessageId }),
    });
    return { ...host, sessionId, text, part, edit, send };
  }

  it.each(["", " \n\t "])("拒绝空白摘要 %j", async (summary) => {
    const host = await fixture();
    try { expect((await host.edit(summary)).status).toBe(400); } finally { host.db.close(); }
  });

  it("按 UTF-8 字节拒绝超 8 KiB 的摘要，恰好 8 KiB 可保存", async () => {
    const host = await fixture();
    try {
      expect((await host.edit("字".repeat(2_731))).status).toBe(400);
      expect((await host.edit(`${"字".repeat(2_730)}ab`)).status).toBe(200);
    } finally { host.db.close(); }
  });

  it("拒绝编辑同会话的非摘要片段", async () => {
    const host = await fixture();
    try { expect((await host.edit("修改", host.text.id)).status).toBe(400); } finally { host.db.close(); }
  });

  it("找不到片段或片段属于另一会话时返回同样的 404", async () => {
    const host = await fixture();
    try {
      const other = await createSession(host.app);
      const missing = await host.edit("修改", "missing");
      const foreign = await host.edit("修改", host.part.id, other);
      expect([missing.status, foreign.status]).toEqual([404, 404]);
      expect(await missing.json()).toEqual(await foreign.json());
    } finally { host.db.close(); }
  });

  it("保存摘要后发送全量更新事件，并原样保留其余字段", async () => {
    const host = await fixture();
    const events: string[] = [];
    const unsubscribe = host.bus.subscribe({ write: (event) => events.push(event), close: () => {} });
    try {
      const response = await host.edit("  修正内容  ");
      expect(response.status).toBe(200);
      const payload: unknown = await response.json();
      expect(payload).toEqual({ ...originalPayload, summary: "  修正内容  ", edited: true, editedAt: expect.any(Number) });
      expect(host.messages.latestActiveCompaction(host.sessionId)?.payload).toEqual(payload);
      const updated = compactionUpdates(events);
      expect(updated).toEqual([expect.objectContaining({
        sessionId: host.sessionId, messageId: host.part.messageId, partId: host.part.id, kind: "compaction",
      })]);
      expect(JSON.parse(updated[0]?.content ?? "null")).toEqual(payload);
    } finally { unsubscribe(); host.db.close(); }
  });

  it("未触发压缩也向模型投喂用户编辑的摘要，跳过覆盖原文", async () => {
    const requests: ChatRequest[] = [];
    const host = await fixture({ id: "record", async *chat(request) {
      requests.push(request);
      yield { type: "done", finishReason: "stop" };
    } });
    try {
      expect((await host.edit("更正后的历史事实")).status).toBe(200);
      expect((await host.send("edited-context")).status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.messages).toContainEqual({ role: "system", content: expect.stringMatching(/用户编辑的更早对话摘要[\s\S]*更正后的历史事实/) });
      expect(JSON.stringify(requests[0]?.messages)).not.toMatch(/此前生成的摘要|已覆盖的原文/);
    } finally { host.db.close(); }
  });

  it("再次压缩发布新摘要，并实时更新已并入的旧摘要", async () => {
    const requests: ChatRequest[] = [];
    const provider: LlmProvider = { id: "record", async *chat(request) {
      requests.push(request);
      yield { type: "text_delta", text: requests.length === 1 ? "合并后的历史事实" : "回复" };
      yield { type: "done", finishReason: "stop" };
    } };
    const host = await fixture(provider);
    const { sessionId, messages } = host;
    const events: string[] = [];
    const unsubscribe = host.bus.subscribe({ write: (event) => events.push(event), close: () => {} });
    try {
      for (let index = 0; index < 26; index += 1) {
        const row = messages.append({ sessionId, role: index % 2 === 0 ? "user" : "assistant" }).message;
        messages.appendPart({ messageId: row.id, kind: "text", content: `后续消息 ${index}` });
        if (row.role === "assistant") messages.markCompleted(row.id);
      }
      for (let index = 0; index < 3; index += 1) {
        host.usage.record({ sessionId, agentId: "default", providerId: provider.id, model: "mock-model", promptTokens: 60_000, completionTokens: 5 });
      }
      expect((await host.send("merge-context")).status).toBe(200);
      expect(requests).toHaveLength(2);
      const merged = messages.latestActiveCompaction(sessionId);
      expect(merged?.payload).toMatchObject({ summary: "合并后的历史事实", level: 2, coversFromSeq: 1 });
      expect(merged?.payload.superseded).toBeUndefined();
      const stored = messages.getPartBySession(sessionId, host.part.id);
      expect(JSON.parse(stored?.content ?? "null")).toEqual({ ...originalPayload, superseded: true });
      expect(compactionUpdates(events)).toEqual([expect.objectContaining({
        sessionId, messageId: host.part.messageId, partId: host.part.id, kind: "compaction", content: stored?.content,
      })]);
      const deltas = events.filter((event) => event.includes("event: message.part.delta") && event.includes('"kind":"compaction"'));
      expect(deltas).toHaveLength(1);
      expect(deltas[0]).toContain(merged?.id);
      expect(JSON.stringify(requests[0]?.messages)).not.toContain("已覆盖的原文");
      expect(JSON.stringify(requests[1]?.messages)).not.toContain(originalPayload.summary);
    } finally { unsubscribe(); host.db.close(); }
  });
});

function compactionUpdates(events: string[]) {
  return events
    .filter((event) => event.includes("event: message.part.updated\n"))
    .map((event) => MessagePartUpdated.parse(JSON.parse(/^data: (.*)$/mu.exec(event)?.[1] ?? "null")));
}
