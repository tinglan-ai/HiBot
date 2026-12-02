import { describe, expect, it } from "vitest";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import type { ModelRuntime } from "../src/model-runtime.js";
import { buildOriginalPayload, compactionPrompt, estimatePromptTokens, planCompaction } from "../src/compaction.js";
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
