import { describe, expect, it } from "vitest";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import { auth, makeHost, textEvents } from "./helpers.js";

/**
 * 限流重试（R1「模型供应商限流」的缓解措施第 2 条：指数退避）。
 *
 * 要证明的是**用户不用为一次 429 重新说一遍需求**：
 * 网关抖一下、限流一下，宿主自己退避重试；只有真的三连失败才把红字亮出来。
 *
 * 三条边界都是产品行为，不是实现细节：
 * 1. 前几次失败、后来好了 → 用户看到的是正常回复，全程没有红字；
 * 2. 三连失败 → 红字只出现一次（不是三次），消息保持未完成、可以重新生成；
 * 3. 已经吐了字之后才失败 → **不重试**（重试会让用户看到两份内容）。
 */

interface FlakyOptions {
  /** 前几次调用返回 429，之后正常 */
  failures: number;
  /** 失败的那一次先吐一段正文再报错（模拟"说到一半断了"） */
  partialBeforeError?: string;
}

function flakyProvider(options: FlakyOptions): { provider: LlmProvider; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    provider: {
      id: "flaky",
      async *chat() {
        calls += 1;
        if (calls <= options.failures) {
          if (options.partialBeforeError !== undefined) {
            yield { type: "text_delta", text: options.partialBeforeError } satisfies LlmEvent;
          }
          yield {
            type: "error",
            code: "MODEL_RATE_LIMITED",
            message: "模型服务返回 429：rate limited",
            retryable: true,
          } satisfies LlmEvent;
          yield { type: "done", finishReason: null } satisfies LlmEvent;
          return;
        }
        for (const event of textEvents("好了，这次答上来了")) yield event;
      },
    },
  };
}

async function newSession(app: ReturnType<typeof makeHost>["app"]): Promise<string> {
  const created = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: "default" }),
  });
  return ((await created.json()) as { session: { id: string } }).session.id;
}

interface MessageDto {
  id: string;
  role: string;
  completedAt: number | null;
  parts: Array<{ kind: string; content: string }>;
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

describe("限流重试", () => {
  it("前两次 429、第三次好了：用户看到的是正常回复，全程没有红字", async () => {
    const flaky = flakyProvider({ failures: 2 });
    const { app, bus } = makeHost({ provider: flaky.provider });
    const sessionId = await newSession(app);
    const errors: string[] = [];
    bus.subscribe({
      write: (chunk) => {
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const event = JSON.parse(line.slice("data: ".length)) as { type?: string };
          if (event.type === "error") errors.push(line);
        }
      },
      close: () => {},
    });

    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "限流了也请答一下", clientMessageId: "retry-1" }),
    });

    expect(sent.status).toBe(200);
    // 三次调用 = 首发一次 + 两次重试
    expect(flaky.calls()).toBe(3);
    const messages = await listMessages(app, sessionId);
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant?.parts.some((p) => p.content.includes("好了，这次答上来了"))).toBe(true);
    expect(assistant?.completedAt).not.toBeNull();
    // 中途那两次失败不该在界面上闪红条——用户看到的是"红了一下又好了"
    expect(errors).toEqual([]);
  }, 30_000);

  it("三连 429：红字只亮一次，消息保持未完成（还能重新生成）", async () => {
    const flaky = flakyProvider({ failures: 99 });
    const { app, bus } = makeHost({ provider: flaky.provider });
    const sessionId = await newSession(app);
    let errorEvents = 0;
    bus.subscribe({
      write: (chunk) => {
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const event = JSON.parse(line.slice("data: ".length)) as { type?: string };
          if (event.type === "error") errorEvents += 1;
        }
      },
      close: () => {},
    });

    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "一直限流", clientMessageId: "retry-2" }),
    });

    expect(sent.status).toBe(500);
    // 首发 + 两次重试：重试用完就停，不无限打
    expect(flaky.calls()).toBe(3);
    // 三次内部失败，只有最后一次对用户亮红字
    expect(errorEvents).toBe(1);
    const messages = await listMessages(app, sessionId);
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant?.completedAt).toBeNull();
  }, 30_000);

  it("已经吐了字才失败：不重试——重试会让用户看到两份内容", async () => {
    const flaky = flakyProvider({ failures: 1, partialBeforeError: "说到一半" });
    const { app } = makeHost({ provider: flaky.provider });
    const sessionId = await newSession(app);

    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "说一半断了", clientMessageId: "retry-3" }),
    });

    expect(sent.status).toBe(500);
    // 只调了一次：有内容就不重来
    expect(flaky.calls()).toBe(1);
    const messages = await listMessages(app, sessionId);
    const assistant = messages.find((m) => m.role === "assistant");
    // 已经说出来的那半句要留着，不能因为失败就抹掉
    expect(assistant?.parts.some((p) => p.content.includes("说到一半"))).toBe(true);
    expect(assistant?.completedAt).toBeNull();
  }, 30_000);

  it("不可重试的错误（比如鉴权失败）不重试：重试只会把同一笔钱再花一遍", async () => {
    let calls = 0;
    const provider: LlmProvider = {
      id: "auth-fail",
      async *chat() {
        calls += 1;
        yield { type: "error", code: "MODEL_UNAUTHORIZED", message: "401", retryable: false } satisfies LlmEvent;
        yield { type: "done", finishReason: null } satisfies LlmEvent;
      },
    };
    const { app } = makeHost({ provider });
    const sessionId = await newSession(app);
    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "key 错了", clientMessageId: "retry-4" }),
    });
    expect(sent.status).toBe(500);
    expect(calls).toBe(1);
  }, 30_000);
});
