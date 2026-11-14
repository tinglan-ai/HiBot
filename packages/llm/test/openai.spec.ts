import { describe, expect, it } from "vitest";
import { createOpenAiCompatibleProvider } from "../src/openai-compatible.js";
import type { LlmEvent } from "../src/types.js";

function fakeFetch(sseBody: string, status = 200): typeof fetch {
  return (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseBody));
          controller.close();
        },
      }),
      { status, headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;
}

async function collect(provider: ReturnType<typeof createOpenAiCompatibleProvider>): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const e of provider.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
    events.push(e);
  }
  return events;
}

describe("OpenAI 兼容适配器", () => {
  it("把 content 转成 text_delta，reasoning_content 转成 reasoning_delta", async () => {
    const body = [
      'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"你好"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":"stop"}]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");

    const events = await collect(
      createOpenAiCompatibleProvider({ id: "t", baseURL: "http://x", apiKey: "k", fetchImpl: fakeFetch(body) }),
    );

    expect(events.filter((e) => e.type === "reasoning_delta")).toHaveLength(1);
    const texts = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text);
    expect(texts.join("")).toBe("你好，世界");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("工具调用参数按 index 增量拼装", async () => {
    const body = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"get_weather","arguments":"{\\"ci"}}]}}]}',
      "",
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ty\\":\\"北京\\"}"}}]}}]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");

    const events = await collect(
      createOpenAiCompatibleProvider({ id: "t", baseURL: "http://x", apiKey: "k", fetchImpl: fakeFetch(body) }),
    );

    const start = events.find((e) => e.type === "tool_call_start");
    expect(start).toMatchObject({ index: 0, id: "c1", name: "get_weather" });

    const args = events
      .filter((e) => e.type === "tool_call_delta")
      .map((e) => (e as { argumentsDelta: string }).argumentsDelta)
      .join("");
    expect(JSON.parse(args)).toEqual({ city: "北京" });

    expect(events.some((e) => e.type === "tool_call_end")).toBe(true);
  });

  it("透传 usage（含缓存命中）", async () => {
    const body = [
      'data: {"choices":[{"delta":{"content":"x"}}]}',
      "",
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":60}}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");

    const events = await collect(
      createOpenAiCompatibleProvider({ id: "t", baseURL: "http://x", apiKey: "k", fetchImpl: fakeFetch(body) }),
    );

    const usage = events.find((e) => e.type === "usage");
    expect(usage).toMatchObject({ inputTokens: 100, outputTokens: 20, cachedTokens: 60 });
  });

  it("429 转成可重试的错误事件，且仍以 done 收尾", async () => {
    const provider = createOpenAiCompatibleProvider({
      id: "t",
      baseURL: "http://x",
      apiKey: "k",
      fetchImpl: fakeFetch('{"error":"rate limited"}', 429),
    });
    const events = await collect(provider);
    const err = events.find((e) => e.type === "error");
    expect(err).toMatchObject({ code: "MODEL_RATE_LIMITED", retryable: true });
    expect(events.at(-1)?.type).toBe("done");
  });

  it("空 body 也不会崩", async () => {
    const events = await collect(
      createOpenAiCompatibleProvider({ id: "t", baseURL: "http://x", apiKey: "k", fetchImpl: fakeFetch("") }),
    );
    expect(events.at(-1)?.type).toBe("done");
  });
});
