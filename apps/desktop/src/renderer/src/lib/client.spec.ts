import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "./client.js";

/**
 * 事件流的两条边界：
 * 1. 对端把流关了，必须报断线——否则界面一直显示"已连接"；
 * 2. 我们自己取消订阅（组件卸载）时不能报——那不是故障。
 */
function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        // 关流 = 宿主或代理把连接掐了
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const eventFrame = (event: Record<string, unknown>): string => `data: ${JSON.stringify(event)}\n\n`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("事件流断线", () => {
  it("对端关掉流时要报断线，不能让界面一直显示已连接", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(sseResponse([])));
    const onError = vi.fn<(message: string) => void>();

    createClient("http://127.0.0.1:1", "t").subscribe(() => {}, onError);

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[0]).toContain("连接已断开");
  });

  it("主动取消订阅（组件卸载）不算断线，不弹错", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(sseResponse([])));
    const onError = vi.fn<(message: string) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(() => {}, onError);
    unsubscribe();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onError).not.toHaveBeenCalled();
  });

  it("流里的正常帧仍然解析并派发", async () => {
    const frame = eventFrame({
      type: "message.completed",
      seq: 1,
      at: 1,
      sessionId: "s1",
      messageId: "m1",
      usage: null,
    });
    vi.stubGlobal("fetch", () => Promise.resolve(sseResponse([frame])));
    const onEvent = vi.fn<(event: { type: string; messageId?: string }) => void>();

    createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {});

    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    expect(onEvent.mock.calls[0]?.[0]).toMatchObject({ type: "message.completed", messageId: "m1" });
  });
});
