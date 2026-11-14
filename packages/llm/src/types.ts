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

/** 一次工具调用。arguments 是模型给的 JSON 字符串，执行前必须校验。 */
export interface ToolCallPayload {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** role=assistant 时，本轮发起的工具调用 */
  toolCalls?: ToolCallPayload[];
  /** role=tool 时，回应的是哪一次调用 */
  toolCallId?: string;
}

/** 发给模型的工具描述（OpenAI function calling 格式）。 */
export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  messages: ChatMessage[];
  model: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** 本回合投喂给模型的工具子集（《10-架构/04》§2.15 按需投喂） */
  tools?: ToolSpec[];
}

export interface LlmProvider {
  readonly id: string;
  /** 流式对话。实现方必须保证：正常结束时发一个 done（无论成功与否）。 */
  chat(request: ChatRequest): AsyncGenerator<LlmEvent, void, void>;
}
