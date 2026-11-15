import type { ChatRequest, LlmEvent } from "@hibot/llm";
import { createMockProvider } from "@hibot/llm";
import { describe, expect, it } from "vitest";
import { rewritePersona } from "../src/persona-rewrite.js";

/** 按顺序分片吐出文本的假 provider：模拟真实流式响应的聚合路径。 */
function chunkedProvider(parts: readonly string[], seen?: ChatRequest[]): ReturnType<typeof createMockProvider> {
  return createMockProvider((request) => {
    seen?.push(request);
    const events: LlmEvent[] = parts.map((text) => ({ type: "text_delta", text }));
    events.push({ type: "done", finishReason: "stop" });
    return events;
  });
}

describe("rewritePersona", () => {
  it("把分片返回的 text_delta 拼成完整文本", async () => {
    const provider = chunkedProvider(["## 你是谁\n", "你是小林，", "说话直接。"]);
    const result = await rewritePersona({
      provider,
      model: "m",
      persona: "## 你是谁\n你是小林。",
      instruction: "说话直接一点",
    });
    expect(result).toBe("## 你是谁\n你是小林，说话直接。");
  });

  it("模型仍包着代码围栏时剥掉围栏，不要让人格存成一整块代码", async () => {
    const provider = chunkedProvider(["\n```markdown\n## 你是谁\n你是小林。\n```\n"]);
    const result = await rewritePersona({
      provider,
      model: "m",
      persona: "## 你是谁\n你是小林。",
      instruction: "换个说法",
    });
    expect(result).toBe("## 你是谁\n你是小林。");
  });

  it("空结果抛中文错误，不能拿一个空人格覆盖用户原稿", async () => {
    const provider = chunkedProvider(["   "]);
    await expect(
      rewritePersona({ provider, model: "m", persona: "P", instruction: "改" }),
    ).rejects.toThrow("模型没有改出内容");
  });

  it("超过 4000 字抛中文错误", async () => {
    const provider = chunkedProvider(["x".repeat(4001)]);
    await expect(
      rewritePersona({ provider, model: "m", persona: "P", instruction: "改" }),
    ).rejects.toThrow("超过了 4000 字上限");
  });

  it("请求里带着当前人格与用户要求，system prompt 说清只输出人格", async () => {
    const seen: ChatRequest[] = [];
    const provider = chunkedProvider(["新人格"], seen);
    await rewritePersona({
      provider,
      model: "glm-5.3",
      persona: "## 你是谁\n你是老周。",
      instruction: "更像同事，不要像客服",
    });

    const request = seen[0];
    expect(request?.model).toBe("glm-5.3");
    const system = request?.messages.find((m) => m.role === "system")?.content ?? "";
    expect(system).toContain("人格编辑助手");
    expect(system).toContain("不解释");
    expect(system).toContain("代码围栏");
    const user = request?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(user).toContain("你是老周");
    expect(user).toContain("更像同事，不要像客服");
    // 低温度 + 够写一篇人格的 token 预算
    expect(request?.temperature).toBeLessThanOrEqual(0.4);
    expect(request?.maxTokens).toBeGreaterThanOrEqual(1200);
  });

  it("provider 的 error 事件转成异常，而不是悄悄返回半截文本", async () => {
    const provider = createMockProvider(() => [
      { type: "text_delta", text: "改到一半" },
      { type: "error", code: "MODEL_UNAVAILABLE", message: "模型服务返回 500", retryable: true },
      { type: "done", finishReason: null },
    ]);
    await expect(
      rewritePersona({ provider, model: "m", persona: "P", instruction: "改" }),
    ).rejects.toThrow("模型服务返回 500");
  });
});
