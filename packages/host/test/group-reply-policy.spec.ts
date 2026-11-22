import { describe, expect, it } from "vitest";
import type { LlmProvider } from "@hibot/llm";
import { auth, makeHost } from "./helpers.js";

/**
 * 群聊「未点名时谁回」。
 *
 * 用计数的假 provider 证明两件事：发消息与重新生成共用同一套选择逻辑；
 * 默认 all 与升级前完全一致（全员各回一条），primary 只在没人被 @ 时收窄到主 Bot。
 */

interface SessionDto {
  id: string;
  agentId: string;
  title: string | null;
  participants: string[];
  replyPolicy?: "all" | "primary";
  updatedAt: number;
}

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  authorAgentId: string | null;
  parts: Array<{ kind: string; content: string }>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 每次 chat() 记一笔是谁在请求；回答里带名字，便于从消息侧反弹出作者。 */
function countingProvider(): { provider: LlmProvider; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    provider: {
      id: "counting",
      async *chat(request) {
        const system = request.messages.find((m) => m.role === "system")?.content ?? "";
        const name = ["小蓝", "小周", "小张"].find((n) => system.includes(`你叫「${n}」`)) ?? "未知";
        calls.push(name);
        yield { type: "text_delta", text: `${name}收到` };
        yield { type: "usage", inputTokens: 10, outputTokens: 5 };
        yield { type: "done", finishReason: "stop" };
      },
    },
  };
}

async function createAgent(app: ReturnType<typeof makeHost>["app"], name: string): Promise<string> {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name, persona: `你是${name}，说话直接。` }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { agent: { id: string } }).agent.id;
}

async function createGroup(
  app: ReturnType<typeof makeHost>["app"],
  agentId: string,
  participantIds: string[],
): Promise<SessionDto> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId, participantIds, title: "策略群" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { session: SessionDto }).session;
}

async function patchSession(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
  body: unknown,
): Promise<Response> {
  return app.request(`/v1/sessions/${sessionId}`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify(body),
  });
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

async function send(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
  text: string,
  clientMessageId: string,
): Promise<void> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ text, clientMessageId }),
  });
  expect(res.status).toBe(200);
}

const assistants = (messages: MessageDto[]): MessageDto[] =>
  messages.filter((m) => m.role === "assistant");

describe("群聊回复策略：未点名时谁回", () => {
  it("默认 all 全员回；PATCH primary 只主 Bot；@ 点名优先；改回 all 又全员回", async () => {
    const { provider, calls } = countingProvider();
    const { app, sessions, db } = makeHost({ provider });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    // 新群默认 all：升级前的群不会因为这次迁移变成"只有主 Bot"
    expect(group.replyPolicy).toBe("all");

    // 1. 默认 all：没人被 @，两只都回
    await send(app, group.id, "大家看下这个方案", "rp-1");
    let messages = await listMessages(app, group.id);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(assistants(messages).map((m) => m.authorAgentId)).toEqual([primary, zhou]);

    // 2. PATCH primary：只改策略列，不动 updatedAt（改设置不是刚聊过）
    const before = sessions.get(group.id);
    expect(before).not.toBeNull();
    await sleep(15);
    const patched = await patchSession(app, group.id, { replyPolicy: "primary" });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { session: SessionDto };
    expect(patchedBody.session.replyPolicy).toBe("primary");
    expect(patchedBody.session.updatedAt).toBe(before?.updatedAt);
    const stored = sessions.get(group.id);
    expect(stored?.replyPolicy).toBe("primary");
    expect(stored?.updatedAt).toBe(before?.updatedAt);

    // 3. 无 @ → 只有主 Bot 一条
    await send(app, group.id, "那就你来定", "rp-2");
    messages = await listMessages(app, group.id);
    expect(assistants(messages).map((m) => m.authorAgentId)).toEqual([primary, zhou, primary]);

    // 4. @ 另一只 → 点名优先，即使策略是 primary 也只有被点的人回
    await send(app, group.id, "@小周 你说说", "rp-3");
    messages = await listMessages(app, group.id);
    expect(assistants(messages).map((m) => m.authorAgentId)).toEqual([
      primary,
      zhou,
      primary,
      zhou,
    ]);

    // 5. PATCH 回 all：无 @ 又变成两只都回
    const restored = await patchSession(app, group.id, { replyPolicy: "all" });
    expect(restored.status).toBe(200);
    await send(app, group.id, "还是大家都说说", "rp-4");
    messages = await listMessages(app, group.id);
    expect(assistants(messages).map((m) => m.authorAgentId)).toEqual([
      primary,
      zhou,
      primary,
      zhou,
      primary,
      zhou,
    ]);
    // 五句话各自唤醒的人次：2 + 1 + 1 + 2 = 6；provider 调用次数与落库回复数一致
    expect(calls).toHaveLength(6);
    db.close();
  });

  it("非法值、空 PATCH 都 400；标题与策略可以一起改", async () => {
    const { app, sessions, db } = makeHost({ provider: countingProvider().provider });
    const group = await createGroup(app, "default", [await createAgent(app, "小周")]);

    for (const body of [{}, { replyPolicy: "everyone" }, { replyPolicy: null }, { title: "" }]) {
      const res = await patchSession(app, group.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION_FAILED");
    }
    // 失败请求不能偷偷落库
    expect(sessions.get(group.id)?.replyPolicy).toBe("all");
    expect(sessions.get(group.id)?.title).toBe("策略群");

    const combined = await patchSession(app, group.id, { title: "只改这两项", replyPolicy: "primary" });
    expect(combined.status).toBe(200);
    const body = (await combined.json()) as { session: SessionDto };
    expect(body.session.title).toBe("只改这两项");
    expect(body.session.replyPolicy).toBe("primary");
    expect(sessions.get(group.id)?.title).toBe("只改这两项");
    expect(sessions.get(group.id)?.replyPolicy).toBe("primary");
    db.close();
  });

  it("重新生成也按策略：primary 群失败后只重跑主 Bot，不惊动其他成员", async () => {
    let failNext = true;
    const calls: string[] = [];
    const provider: LlmProvider = {
      id: "retry-counting",
      async *chat(request) {
        const system = request.messages.find((m) => m.role === "system")?.content ?? "";
        const name = ["小蓝", "小周"].find((n) => system.includes(`你叫「${n}」`)) ?? "未知";
        calls.push(name);
        if (failNext) throw new Error("模拟网关 500");
        yield { type: "text_delta", text: `${name}补上了` };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { app, db } = makeHost({ provider });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    expect((await patchSession(app, group.id, { replyPolicy: "primary" })).status).toBe(200);

    const sent = await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "这句先失败", clientMessageId: "rp-retry-1" }),
    });
    expect(sent.status).toBe(500);
    expect(calls).toEqual(["小蓝"]);

    failNext = false;
    const user = (await listMessages(app, group.id)).find((m) => m.role === "user");
    expect(user).toBeDefined();
    const retried = await app.request(
      `/v1/sessions/${group.id}/messages/${user?.id ?? ""}/retry`,
      { method: "POST", headers: auth },
    );
    expect(retried.status).toBe(200);
    // 两次都只叫了主 Bot：重试路径复用的也是 chooseResponders
    expect(calls).toEqual(["小蓝", "小蓝"]);
    expect(
      assistants(await listMessages(app, group.id)).every((m) => m.authorAgentId === primary),
    ).toBe(true);
    db.close();
  });

  it("单聊仍然一条回复；策略对单聊没有副作用", async () => {
    const { provider } = countingProvider();
    const { app, db } = makeHost({ provider });
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const sessionId = ((await created.json()) as { session: SessionDto }).session.id;

    await send(app, sessionId, "你好", "rp-solo-1");
    expect(assistants(await listMessages(app, sessionId))).toHaveLength(1);

    expect((await patchSession(app, sessionId, { replyPolicy: "primary" })).status).toBe(200);
    await send(app, sessionId, "再问一句", "rp-solo-2");
    const replies = assistants(await listMessages(app, sessionId));
    expect(replies).toHaveLength(2);
    expect(replies.every((m) => m.authorAgentId === "default")).toBe(true);
    db.close();
  });
});
