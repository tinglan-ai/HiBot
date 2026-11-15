import { parseSse } from "./sse.js";
import type { ChatMessage, ChatRequest, LlmEvent, LlmProvider } from "./types.js";

/**
 * 内部消息 → 线上格式。
 *
 * 两种消息需要特殊处理，漏了会导致工具循环第二轮直接被网关拒：
 * - assistant 带 tool_calls 时必须原样回传（否则模型不知道上次调了什么）
 * - tool 消息必须带 tool_call_id（否则网关对不上是哪一次调用）
 */
function toWireMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === "tool") {
      return { role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content };
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: m.content === "" ? null : m.content,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

export interface OpenAiCompatibleOptions {
  id: string;
  baseURL: string;
  apiKey: string;
  /** 注入 fetch，便于测试 */
  fetchImpl?: typeof fetch;
  /**
   * 连接/响应头超时；流式读取阶段则作为**空闲超时**——连续这么久没有收到新数据才中断。
   *
   * 它不是整条请求的总时长：长回复只要持续有数据就不该被 60 秒截断。
   */
  requestTimeoutMs?: number;
}

interface ChunkChoice {
  delta?: {
    content?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{
      index: number;
      id?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
}
interface Chunk {
  choices?: ChunkChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/**
 * OpenAI Chat Completions 兼容适配器。
 *
 * 一个适配器覆盖 DeepSeek / GLM / Kimi / Qwen / Claude(经网关) / OpenRouter / Ollama 等
 * ——前提是它们都说 OpenAI 协议（ADR-0008 的实测结论）。
 *
 * 已知差异都在这里吸收：
 * - `reasoning_content`（DeepSeek/GLM/Qwen/Kimi 都有，OpenAI 是 `reasoning`）
 * - 工具调用参数是**增量字符串**，需要按 index 拼装
 * - usage 可能出现在最后一个 chunk，也可能完全没有
 */
export function createOpenAiCompatibleProvider(options: OpenAiCompatibleOptions): LlmProvider {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const endpoint = `${options.baseURL.replace(/\/+$/, "")}/chat/completions`;

  return {
    id: options.id,

    async *chat(request: ChatRequest): AsyncGenerator<LlmEvent, void, void> {
      const timeoutMs = options.requestTimeoutMs ?? 60_000;
      const abort = new AbortController();
      // 第一段是连接/响应头超时；拿到响应后换成读流的空闲超时（见 withIdleTimeout）
      let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => abort.abort(), timeoutMs);
      const clearConnectTimer = (): void => {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      };

      // 外部中断与内部超时合并
      const onAbort = (): void => abort.abort();
      request.signal?.addEventListener("abort", onAbort, { once: true });

      let finishReason: string | null = null;

      try {
        const res = await doFetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({
            model: request.model,
            messages: toWireMessages(request.messages),
            stream: true,
            ...(request.tools && request.tools.length > 0 ? { tools: request.tools } : {}),
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
          }),
          signal: abort.signal,
        });

        if (!res.ok || !res.body) {
          const detail = await safeText(res);
          yield {
            type: "error",
            code: res.status === 429 ? "MODEL_RATE_LIMITED" : "MODEL_UNAVAILABLE",
            message: `模型服务返回 ${res.status}${detail ? `：${detail}` : ""}`,
            retryable: res.status === 429 || res.status >= 500,
          };
          // 契约：无论成功失败都必须以 done 收尾，否则调用方的 for-await 无法区分"结束"与"卡住"
          yield { type: "done", finishReason: null };
          return;
        }

        // 响应头已到：连接超时到此为止，下面按"多久没有新数据"判超时
        clearConnectTimer();
        const toolCalls = new Set<number>();

        for await (const frame of parseSse(withIdleTimeout(res.body, timeoutMs, () => abort.abort()))) {
          if (frame.data === "[DONE]") break;

          let chunk: Chunk;
          try {
            chunk = JSON.parse(frame.data) as Chunk;
          } catch {
            // 有的网关会插入非 JSON 行；跳过而不是让整个流挂掉
            continue;
          }

          if (chunk.usage) {
            yield {
              type: "usage",
              inputTokens: chunk.usage.prompt_tokens ?? 0,
              outputTokens: chunk.usage.completion_tokens ?? 0,
              ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
                ? { cachedTokens: chunk.usage.prompt_tokens_details.cached_tokens }
                : {}),
            };
          }

          const choice = chunk.choices?.[0];
          if (!choice) continue;

          if (choice.finish_reason) finishReason = choice.finish_reason;

          const delta = choice.delta;
          if (!delta) continue;

          if (delta.reasoning_content) {
            yield { type: "reasoning_delta", text: delta.reasoning_content };
          }
          if (delta.content) {
            yield { type: "text_delta", text: delta.content };
          }

          for (const call of delta.tool_calls ?? []) {
            if (!toolCalls.has(call.index)) {
              toolCalls.add(call.index);
              yield {
                type: "tool_call_start",
                index: call.index,
                id: call.id ?? `call_${call.index}`,
                name: call.function?.name ?? "",
              };
            }
            const args = call.function?.arguments;
            if (args) yield { type: "tool_call_delta", index: call.index, argumentsDelta: args };
          }
        }

        for (const index of toolCalls) {
          yield { type: "tool_call_end", index };
        }
      } catch (error) {
        const aborted = abort.signal.aborted;
        yield {
          type: "error",
          code: aborted ? "TOOL_TIMEOUT" : "MODEL_UNAVAILABLE",
          message: aborted ? "模型请求超时" : `模型请求失败：${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
        };
      } finally {
        clearConnectTimer();
        request.signal?.removeEventListener("abort", onAbort);
      }

      // 一定以 done 收尾（成功或失败），让调用方的 for-await 能确定结束
      yield { type: "done", finishReason };
    },
  };
}

/**
 * 流式读取的空闲超时：每收到一个原始 chunk 就重置计时器；超过 ms 没有新数据才报错。
 *
 * 不能只靠 fetch 的 AbortSignal：部分测试/网关的 ReadableStream 不监听 signal，
 * 所以这里同时 error 掉包装流并 abort 底层请求，两条路都断。
 */
function withIdleTimeout(
  stream: ReadableStream<Uint8Array>,
  timeoutMs: number,
  onTimeout: () => void,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const arm = (): void => {
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (finished) return;
      finished = true;
      onTimeout();
      controllerRef?.error(new Error("模型流空闲超时"));
      void reader.cancel("idle timeout").catch(() => {});
    }, timeoutMs);
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      arm();
    },
    async pull(controller) {
      try {
        const result = await reader.read();
        if (finished) return;
        if (result.done) {
          finished = true;
          clear();
          controller.close();
          return;
        }
        arm();
        controller.enqueue(result.value);
      } catch (error) {
        if (finished) return;
        finished = true;
        clear();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finished = true;
      clear();
      await reader.cancel(reason);
    },
  });
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}
