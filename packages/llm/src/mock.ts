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

/**
 * 脚本化 Provider：第一轮发起一次工具调用，之后回一段文本收尾。
 *
 * 只给 E2E 用——坐实"模型要调工具"这条链路，不联网、不花钱、完全可复现。
 * 脚本格式：`tool_call:<工具名>:<JSON 参数>`，由宿主从 HIBOT_MOCK_SCRIPT 读入。
 */
/**
 * 第一次请求直接失败、之后正常的 Provider。
 *
 * 内联重试的 E2E 要制造"宿主收下了用户消息，但回复失败"——只让用户消息落库、
 * 助手消息停在半截，下一次点「重新生成」才拿到正常回复。这个包装只包测试脚本，
 * 生产路径永远不会构造它。
 */
export function createFailOnceProvider(inner: LlmProvider, message = "模拟网关错误：第一次请求失败"): LlmProvider {
  let failed = false;
  return {
    id: inner.id,
    async *chat(request: ChatRequest): AsyncGenerator<LlmEvent, void, void> {
      if (!failed) {
        failed = true;
        throw new Error(message);
      }
      yield* inner.chat(request);
    },
  };
}

export function createScriptedToolProvider(script: string, finalText = "操作处理完成。"): LlmProvider {
  const parsed = /^tool_call:([A-Za-z0-9_]+):(.+)$/s.exec(script.trim());
  const toolName = parsed?.[1];
  const args = parsed?.[2];
  if (!toolName || !args) {
    throw new Error(`脚本格式应为 tool_call:<工具名>:<JSON 参数>，收到：${script}`);
  }
  try {
    JSON.parse(args);
  } catch {
    // 早失败：参数不合法是脚本写错了，别等到回合里变成一个看不懂的工具错误
    throw new Error(`工具参数不是合法 JSON：${args}`);
  }

  let round = 0;
  return createMockProvider(() => {
    round += 1;
    if (round === 1) {
      return [
        { type: "tool_call_start", index: 0, id: "mock-tool-call", name: toolName },
        { type: "tool_call_delta", index: 0, argumentsDelta: args },
        { type: "tool_call_end", index: 0 },
        { type: "done", finishReason: "tool_calls" },
      ];
    }
    return [
      { type: "text_delta", text: finalText },
      { type: "usage", inputTokens: 10, outputTokens: 5 },
      { type: "done", finishReason: "stop" },
    ];
  });
}
