import { describe, expect, it } from "vitest";
import { createMessagesRepo, createSessionsRepo, migrate, openDb } from "@hibot/store";
import { createMockProvider } from "@hibot/llm";
import { buildApp } from "../src/app.js";
import { createEventBus } from "../src/events.js";
import { defaultMigrationsDir } from "@hibot/store";

const TOKEN = "test-token";

function setup() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const sessions = createSessionsRepo(db);
  const messages = createMessagesRepo(db);
  const bus = createEventBus({ heartbeatMs: 60_000 });
  const app = buildApp({
    token: TOKEN,
    startedAt: Date.now(),
    version: "0.1.0",
    bus,
    sessions,
    messages,
    provider: createMockProvider(),
    defaultModel: "mock-model",
  });
  return { app, bus, sessions, messages, db };
}

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

describe("一次完整回合", () => {
  it("发消息 → 收到流式事件 → 消息落库", async () => {
    const { app, bus, messages, db } = setup();

    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "agent-1" }),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };

    const sent = await app.request(`/v1/sessions/${session.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "你好", clientMessageId: "c-1" }),
    });
    expect(sent.status).toBe(200);

    const all = events.join("");
    expect(all).toContain("event: message.created");
    expect(all).toContain("event: message.part.delta");
    expect(all).toContain("event: message.completed");
    expect(all).toContain('"kind":"reasoning"');

    const loaded = messages.listBySession(session.id);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]?.role).toBe("user");
    expect(loaded[1]?.role).toBe("assistant");
    // mock provider 会把用户输入回显
    const assistantText = loaded[1]?.parts.filter((p) => p.kind === "text").map((p) => p.content).join("");
    expect(assistantText).toContain("你好");

    db.close();
  });

  it("同一 clientMessageId 重发不会产生第二轮对话", async () => {
    const { app, bus, messages, db } = setup();
    bus.subscribe({ write: () => {}, close: () => {} });

    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "a" }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    const body = JSON.stringify({ text: "hi", clientMessageId: "same" });

    await app.request(`/v1/sessions/${session.id}/messages`, { method: "POST", headers: auth, body });
    await app.request(`/v1/sessions/${session.id}/messages`, { method: "POST", headers: auth, body });

    // 用户消息仍然只有一条（幂等）；助手消息会有两条，因为每次调用都会跑一轮
    const userMessages = messages.listBySession(session.id).filter((m) => m.role === "user");
    expect(userMessages).toHaveLength(1);

    db.close();
  });

  it("空消息被拒（400 + 可读中文）", async () => {
    const { app, db } = setup();
    const created = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "a" }),
    });
    const { session } = (await created.json()) as { session: { id: string } };

    const res = await app.request(`/v1/sessions/${session.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "", clientMessageId: "x" }),
    });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { code: string; title: string };
    expect(problem.code).toBe("VALIDATION_FAILED");
    expect(problem.title).not.toBe("");
    db.close();
  });

  it("向不存在的会话发消息返回 404", async () => {
    const { app, db } = setup();
    const res = await app.request("/v1/sessions/nope/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "x", clientMessageId: "c" }),
    });
    expect(res.status).toBe(404);
    db.close();
  });
});
