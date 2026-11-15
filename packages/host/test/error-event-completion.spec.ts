import { describe, expect, it } from "vitest";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import { auth, makeHost, textEvents } from "./helpers.js";

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  seq: number;
  completedAt: number | null;
  parts: Array<{ kind: string; content: string }>;
}

/**
 * 网关用 error 事件报错（openai 兼容适配器的真实行为：500/429 不 throw，而是 yield error）。
 * 这不是构造出来的边角情况——它是最常见的失败形态。
 */
function errorEventProvider(): { provider: LlmProvider; recover: () => void } {
  let broken = true;
  return {
    recover: () => {
      broken = false;
    },
    provider: {
      id: "error-event",
      async *chat() {
        if (broken) {
          yield { type: "error", code: "server_error", message: "网关 500", retryable: true } satisfies LlmEvent;
          return;
        }
        for (const event of textEvents("恢复了")) yield event;
      },
    },
  };
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

describe("网关用 error 事件报错时不能算完成", () => {
  it("空回复保持未完成，且可以重新生成", async () => {
    const flaky = errorEventProvider();
    const { app, db } = makeHost({ provider: flaky.provider });
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;

    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "会失败的一句话", clientMessageId: "err-1" }),
    });
    // 网关报错要如实反映到 HTTP：200 会让用户以为"发出去了、它答了"
    expect(sent.status).toBe(500);

    const messages = await listMessages(app, sessionId);
    const user = messages.find((m) => m.role === "user");
    const assistant = messages.find((m) => m.role === "assistant");
    expect(user).toBeDefined();
    expect(assistant).toBeDefined();
    // 关键断言：一个字的回复都没拿到，就不能被记成"已完成"
    expect(assistant?.completedAt).toBeNull();
    expect(assistant?.parts.filter((p) => p.kind === "text")).toHaveLength(0);

    // 而且必须还能重试——这是用户唯一的补救入口
    // 网关恢复后重试必须能成功——这才是"用户唯一的补救入口"
    flaky.recover();
    const retried = await app.request(
      `/v1/sessions/${sessionId}/messages/${user?.id}/retry`,
      { method: "POST", headers: auth },
    );
    expect(retried.status).toBe(200);
    const recovered = (await listMessages(app, sessionId)).filter(
      (m) => m.role === "assistant" && m.completedAt !== null,
    );
    expect(recovered).toHaveLength(1);
    db.close();
  });
});
