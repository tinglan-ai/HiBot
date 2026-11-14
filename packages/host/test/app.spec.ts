import { describe, expect, it } from "vitest";
import { createEventBus } from "../src/events.js";
import { auth, createSession, makeHost, TOKEN } from "./helpers.js";

function makeApp() {
  const { app, bus } = makeHost();
  return { app, token: TOKEN, bus };
}

describe("GET /v1/health", () => {
  it("不需要鉴权，返回协议版本与运行时长", async () => {
    const { app } = makeApp();
    const res = await app.request("/v1/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.protocolVersion).toBe(1);
    expect(body.uptimeMs).toBeGreaterThanOrEqual(1000);
  });
});

describe("鉴权", () => {
  it("没有 token 访问受保护端点返回 401 且带可读中文", async () => {
    const { app } = makeApp();
    const res = await app.request("/v1/events");
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("UNAUTHORIZED");
    expect(typeof body.title).toBe("string");
    expect(body.title).not.toBe("");
  });

  it("错误的 token 同样 401", async () => {
    const { app } = makeApp();
    const res = await app.request("/v1/events", {
      headers: { authorization: "Bearer wrong" },
    });
    expect(res.status).toBe(401);
  });
});

describe("会话接口的输入校验", () => {
  it("agentId 传数字返回 400，而不是 500", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: 5 }),
    });
    expect(res.status).toBe(400);
    db.close();
  });

  it("limit 非法时退回默认值，不会退化成不限量", async () => {
    const { app, messages, db } = makeHost();
    const sessionId = await createSession(app);
    for (let i = 0; i < 210; i += 1) {
      messages.append({ sessionId, role: "user", clientMessageId: `m-${i}` });
    }

    // ?limit=abc → NaN。以前直接传给 SQLite，LIMIT NULL 等于不限量，一次拉全库
    const malformed = await app.request(`/v1/sessions/${sessionId}/messages?limit=abc`, {
      headers: auth,
    });
    expect(((await malformed.json()) as { messages: unknown[] }).messages).toHaveLength(200);

    const negative = await app.request(`/v1/sessions/${sessionId}/messages?limit=-5`, {
      headers: auth,
    });
    expect(((await negative.json()) as { messages: unknown[] }).messages).toHaveLength(1);
    db.close();
  });
});

describe("SSE 断线续传的入口", () => {
  it("客户端带的 Last-Event-ID 会传给事件总线", async () => {
    const { app, bus, db } = makeHost();
    let seen: number | undefined;
    const original = bus.subscribe.bind(bus);
    // 只关心"接线有没有通"：真正补发逻辑由 events.spec.ts 覆盖
    bus.subscribe = (sub, options) => {
      seen = options?.since;
      return original(sub, options);
    };

    const abort = new AbortController();
    const pending = Promise.resolve(
      app.request("/v1/events", { headers: { ...auth, "last-event-id": "7" }, signal: abort.signal }),
    ).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 30));
    abort.abort();
    await pending;

    expect(seen).toBe(7);
    db.close();
  });

  it("也接受 ?since= 查询参数，没带就只收新事件", async () => {
    const { app, bus, db } = makeHost();
    const seen: Array<number | undefined> = [];
    const original = bus.subscribe.bind(bus);
    bus.subscribe = (sub, options) => {
      seen.push(options?.since);
      return original(sub, options);
    };

    for (const path of ["/v1/events?since=3", "/v1/events"]) {
      const abort = new AbortController();
      const pending = Promise.resolve(app.request(path, { headers: auth, signal: abort.signal })).catch(
        () => null,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      abort.abort();
      await pending;
    }

    expect(seen).toEqual([3, undefined]);
    db.close();
  });
});

describe("事件总线", () => {
  it("seq 全局单调递增", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    expect(bus.emit({ type: "a" })).toBe(1);
    expect(bus.emit({ type: "b" })).toBe(2);
    expect(bus.emit({ type: "c" })).toBe(3);
  });

  it("订阅者收到 SSE 帧，格式含 id/event/data", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    const frames: string[] = [];
    bus.subscribe({ write: (c) => frames.push(c), close: () => {} });
    bus.emit({ type: "message.created", sessionId: "s1" });

    const joined = frames.join("");
    expect(joined).toContain(": connected");
    expect(joined).toContain("id: 1");
    expect(joined).toContain("event: message.created");
    expect(joined).toContain('"sessionId":"s1"');
    expect(joined).toContain('"seq":1');
  });

  it("写失败的订阅者会被剔除，不影响其它人", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    const good: string[] = [];
    bus.subscribe({
      write: () => {
        throw new Error("disconnected");
      },
      close: () => {},
    });
    bus.subscribe({ write: (c) => good.push(c), close: () => {} });

    expect(() => bus.emit({ type: "x" })).not.toThrow();
    expect(bus.size()).toBe(1);
    expect(good.join("")).toContain("event: x");
  });
});
