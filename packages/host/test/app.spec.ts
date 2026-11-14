import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createEventBus } from "../src/events.js";

function makeApp() {
  const token = "test-token";
  const bus = createEventBus({ heartbeatMs: 60_000 });
  const app = buildApp({ token, startedAt: Date.now() - 1000, version: "0.1.0", bus });
  return { app, token, bus };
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
