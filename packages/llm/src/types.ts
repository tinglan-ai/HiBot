import { z } from "zod";

/**
 * 内部统一 LLM 事件。
 *
 * 所有供应商的差异必须在适配器里吸收掉，内核只看到这 8 种事件
 * （见 docs-internal/10-架构/05-模型接入层 §2）。
 */
export const LlmEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("reasoning_delta"), text: z.string() }),
  z.object({
    type: z.literal("tool_call_start"),
    index: z.number().int(),
    id: z.string(),
    name: z.string(),
  }),
  z.object({
    type: z.literal("tool_call_delta"),
    index: z.number().int(),
    /** 参数 JSON 的片段（各家都是增量字符串） */
    argumentsDelta: z.string(),
  }),
  z.object({ type: z.literal("tool_call_end"), index: z.number().int() }),
  z.object({
    type: z.literal("usage"),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
  }),
  z.object({ type: z.literal("done"), finishReason: z.string().nullable() }),
]);
export type LlmEvent = z.infer<typeof LlmEvent>;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  model: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LlmProvider {
  readonly id: string;
  /** 流式对话。实现方必须保证：正常结束时发一个 done（无论成功与否）。 */
  chat(request: ChatRequest): AsyncGenerator<LlmEvent, void, void>;
}
