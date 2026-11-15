import { describe, expect, it } from "vitest";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import { auth, makeHost, scriptedProvider, textEvents } from "./helpers.js";

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  seq: number;
  authorAgentId: string | null;
  completedAt: number | null;
  parts: Array<{ kind: string; content: string }>;
}

/** 第一次 chat() 抛错（宿主收下了用户消息、回复失败），之后按 rounds 正常返回。 */
function failFirstThen(...rounds: LlmEvent[][]): LlmProvider {
  let call = 0;
  return {
    id: "flaky",
    async *chat() {
      call += 1;
      if (call === 1) throw new Error("模拟网关 500");
      const events = rounds[Math.min(call - 2, rounds.length - 1)] ?? [];
      for (const event of events) yield event;
    },
  };
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { messages: MessageDto[] };
  return body.messages;
}

async function createAgent(app: ReturnType<typeof makeHost>["app"], name: string): Promise<string> {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { agent: { id: string } }).agent.id;
}

const textOf = (m: MessageDto): string =>
  m.parts.filter((p) => p.kind === "text").map((p) => p.content).join("");

describe("内联重试：POST /v1/sessions/:id/messages/:messageId/retry", () => {
  it("首次回复失败后，用原用户消息重跑成功，不重复插入用户消息", async () => {
    const { app, messages, db } = makeHost({ provider: failFirstThen(textEvents("重试成功")) });
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;

    const failed = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "第一次会失败", clientMessageId: "retry-1" }),
    });
    expect(failed.status).toBe(500);

    const afterFail = await listMessages(app, sessionId);
    const user = afterFail.find((m) => m.role === "user");
    expect(user).toBeDefined();
    // 失败留下的半截回复：存在、但不完整
    expect(afterFail.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(afterFail.find((m) => m.role === "assistant")?.completedAt).toBeNull();
    expect(messages.hasCompletedAssistantAfter(sessionId, user?.seq ?? 0)).toBe(false);

    const retried = await app.request(
      `/v1/sessions/${sessionId}/messages/${user?.id}/retry`,
      { method: "POST", headers: auth },
    );
    expect(retried.status).toBe(200);

    const after = await listMessages(app, sessionId);
    expect(after.filter((m) => m.role === "user")).toHaveLength(1);
    expect(after.filter((m) => m.role === "assistant")).toHaveLength(2);
    const replies = after.filter((m) => m.role === "assistant");
    expect(textOf(replies[0]!)).not.toBe("重试成功");
    expect(textOf(replies[1]!)).toBe("重试成功");
    expect(replies[1]?.completedAt).not.toBeNull();
    db.close();
  });

  it("非用户消息返回 400", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好的")]) });
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "你好", clientMessageId: "retry-2" }),
    });
    const assistant = (await listMessages(app, sessionId)).find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();

    const res = await app.request(`/v1/sessions/${sessionId}/messages/${assistant?.id}/retry`, {
      method: "POST",
      headers: auth,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toContain("用户消息");
    db.close();
  });

  it("已经有完成的助手回复时返回 409，不会回答两遍", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("答完了")]) });
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "这句话已经有人回了", clientMessageId: "retry-3" }),
    });
    const user = (await listMessages(app, sessionId)).find((m) => m.role === "user");

    const res = await app.request(`/v1/sessions/${sessionId}/messages/${user?.id}/retry`, {
      method: "POST",
      headers: auth,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { detail: string }).detail).toContain("已经有回复");
    db.close();
  });

  it("会话不存在返回 404；消息不存在返回 404", async () => {
    const { app, db } = makeHost();
    const missingSession = await app.request("/v1/sessions/nope/messages/m1/retry", {
      method: "POST",
      headers: auth,
    });
    expect(missingSession.status).toBe(404);

    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const missingMessage = await app.request(`/v1/sessions/${sessionId}/messages/nope/retry`, {
      method: "POST",
      headers: auth,
    });
    expect(missingMessage.status).toBe(404);
    db.close();
  });

  /**
   * 群聊重试。
   *
   * 注意前提：群聊是**并行**回复的，所以"只让第一只失败"在群聊里做不到——
   * 两只同时开跑，谁先拿到 failFirstThen 的那次失败是不确定的。这里改成
   * 让**每只都失败**（网关整体 500），再让重试时全部成功，这才是群聊里
   * "整轮失败 → 重新生成"的真实形状。
   */
  it("群聊整轮失败后重试：两只都重答，用户消息仍然只有一条", async () => {
    let down = true;
    const provider: LlmProvider = {
      id: "group-flaky",
      async *chat() {
        if (down) throw new Error("模拟网关 500");
        // 按请求顺序给不同回答，靠 prompt 里的作者名区分是谁在问
        for (const event of textEvents("重答成功")) yield event;
      },
    };
    const { app, db } = makeHost({ provider });
    const zhou = await createAgent(app, "小周");
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default", participantIds: [zhou], title: "群" }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;

    const failed = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "群里重新来一次", clientMessageId: "retry-group" }),
    });
    expect(failed.status).toBe(500);
    const user = (await listMessages(app, sessionId)).find((m) => m.role === "user");

    down = false;
    const retried = await app.request(`/v1/sessions/${sessionId}/messages/${user?.id}/retry`, {
      method: "POST",
      headers: auth,
    });
    expect(retried.status).toBe(200);

    const after = await listMessages(app, sessionId);
    // 用户消息只有一条：重试不重复插入
    expect(after.filter((m) => m.role === "user")).toHaveLength(1);
    const replies = after.filter((m) => m.role === "assistant");
    // 失败的半截两条 + 重试成功两条；重试的两条作者是群里两只 Bot 各一条
    const retriedReplies = replies.filter((m) => m.completedAt !== null);
    expect(retriedReplies).toHaveLength(2);
    expect(new Set(retriedReplies.map((m) => m.authorAgentId))).toEqual(new Set(["default", zhou]));
    for (const reply of retriedReplies) expect(textOf(reply)).toBe("重答成功");
    db.close();
  });
});
