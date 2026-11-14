import type { ChatRequest, LlmEvent, LlmProvider } from "./types.js";

/**
 * 测试用 Provider。不联网、不花钱、可复现。
 *
 * 用它的地方：
 * - 单元测试（断言事件序列）
 * - E2E（没有模型 Key 时也能跑通整条链路）
 */
export function createMockProvider(
  script: (request: ChatRequest) => LlmEvent[] = (req) => [
    { type: "reasoning_delta", text: "思考一下" },
    { type: "text_delta", text: `收到：${req.messages.at(-1)?.content ?? ""}` },
    { type: "usage", inputTokens: 10, outputTokens: 5 },
    { type: "done", finishReason: "stop" },
  ],
): LlmProvider {
  return {
    id: "mock",
    async *chat(request: ChatRequest): AsyncGenerator<LlmEvent, void, void> {
      for (const event of script(request)) yield event;
    },
  };
}
