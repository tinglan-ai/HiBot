import { randomUUID } from "node:crypto";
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

  /**
   * 目录式守卫：**每一个**已注册的 /v1 路由都必须挡住无令牌请求。
   *
   * 为什么需要"目录式"而不是逐个写：问题的形状是"新加的路由挂错了位置"，
   * 而 Hono 按注册顺序匹配——路由若注册在鉴权中间件之前，处理器跑完就返回，
   * 中间件根本没机会执行。这在历史上真实发生过一次：任务步骤、预算、导出/导入
   * 三组路由挂在了中间件之前，于是无令牌就能 `GET /v1/export`（整库数据）、
   * `PUT /v1/budget`（改花钱上限）。
   *
   * 所以这里不枚举具体路径，而是**从 app.routes 里把所有 /v1 路由取出来**逐个打一遍：
   * 以后谁再往中间件上面挂路由，这条会立刻红。健康检查、头像读取、生图结果读取是
   * 三个已知豁免，显式列出来而不是"跳过所有 GET"，免得将来多一条豁免没人发现。
   */
  it("无令牌访问任意 /v1 路由一律 401（健康检查、头像与生图结果读除外）", async () => {
    const { app } = makeHost();
    const exempt = ["/v1/health"];
    const routes = app.routes
      .filter((r) => r.path.startsWith("/v1/"))
      // 路由模板里的 :param 换成占位值，只验鉴权顺序，不验业务
      .map((r) => ({ method: r.method, path: r.path.replace(/:[A-Za-z0-9_]+/g, "x") }));

    expect(routes.length, "一条 /v1 路由都没取到，这个守卫就白写了").toBeGreaterThan(20);

    const leaked: string[] = [];
    for (const route of routes) {
      if (exempt.includes(route.path)) continue;
      if (route.path.startsWith("/v1/avatars/")) continue;
      // 生图结果：<img src> 带不了令牌，和头像同一个理由（见下面那条单独的用例）
      if (route.path.startsWith("/v1/blobs/")) continue;
      const res = await app.request(route.path, { method: route.method });
      if (res.status !== 401) leaked.push(`${route.method} ${route.path} → ${res.status}`);
    }
    expect(leaked, "这些路由在鉴权中间件之前注册了（无令牌可访问）").toEqual([]);
  });

  /**
   * 免鉴权的那条必须回 404，不能回 401：`<img src="/v1/blobs/xxx">` 是浏览器自己发的请求，
   * 带不了令牌——401 会让界面上所有生图变成一个破图标。
   */
  it("生图结果读免鉴权：未知 id 是 404，不是 401", async () => {
    const { app } = makeHost();
    const res = await app.request("/v1/blobs/x");
    expect(res.status).toBe(404);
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

  it("limit 非法时退回默认 50，钳在 1..200，不会退化成不限量", async () => {
    const { app, messages, db } = makeHost();
    const sessionId = await createSession(app);
    for (let i = 0; i < 210; i += 1) {
      messages.append({ sessionId, role: "user", clientMessageId: `m-${i}` });
    }

    // ?limit=abc → NaN。以前直接传给 SQLite，LIMIT NULL 等于不限量，一次拉全库
    const malformed = await app.request(`/v1/sessions/${sessionId}/messages?limit=abc`, {
      headers: auth,
    });
    const malformedBody = (await malformed.json()) as { messages: unknown[]; hasMore: boolean };
    expect(malformedBody.messages).toHaveLength(50);
    expect(malformedBody.hasMore).toBe(true);

    const negative = await app.request(`/v1/sessions/${sessionId}/messages?limit=-5`, {
      headers: auth,
    });
    const negativeBody = (await negative.json()) as { messages: unknown[]; hasMore: boolean };
    expect(negativeBody.messages).toHaveLength(1);
    expect(negativeBody.hasMore).toBe(true);

    const tooBig = await app.request(`/v1/sessions/${sessionId}/messages?limit=9999`, {
      headers: auth,
    });
    expect(((await tooBig.json()) as { messages: unknown[] }).messages).toHaveLength(200);
    db.close();
  });

  it("before 必须是正整数，非法值 400 VALIDATION_FAILED", async () => {
    const { app, messages, db } = makeHost();
    const sessionId = await createSession(app);
    messages.append({ sessionId, role: "user" });

    for (const bad of ["abc", "0", "-3", "1.5", "1e3", " 2"]) {
      const res = await app.request(
        `/v1/sessions/${sessionId}/messages?before=${encodeURIComponent(bad)}`,
        { headers: auth },
      );
      expect(res.status, `before=${bad} 应该 400`).toBe(400);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe("VALIDATION_FAILED");
    }
    db.close();
  });

  it("before 翻页：返回严格更早的一页与 hasMore，并带 oldestSeq 供下一次游标", async () => {
    const { app, messages, db } = makeHost();
    const sessionId = await createSession(app);
    for (let i = 0; i < 120; i += 1) {
      messages.append({ sessionId, role: "user", clientMessageId: `p-${i}` });
    }

    const first = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
    const firstBody = (await first.json()) as {
      messages: Array<{ id: string }>;
      hasMore: boolean;
      oldestSeq: number;
    };
    expect(firstBody.messages).toHaveLength(50);
    expect(firstBody.hasMore).toBe(true);
    // 120 条里首屏是 71..120，游标指向 71；按 seq 升序返回
    expect(firstBody.oldestSeq).toBe(71);

    const second = await app.request(
      `/v1/sessions/${sessionId}/messages?before=${firstBody.oldestSeq}&limit=50`,
      { headers: auth },
    );
    const secondBody = (await second.json()) as {
      messages: Array<{ id: string }>;
      hasMore: boolean;
      oldestSeq: number;
    };
    expect(secondBody.messages).toHaveLength(50);
    expect(secondBody.hasMore).toBe(true);
    expect(secondBody.oldestSeq).toBe(21);
    // 两页不能有重叠：before 是严格小于
    const firstIds = new Set(firstBody.messages.map((m) => m.id));
    expect(secondBody.messages.some((m) => firstIds.has(m.id))).toBe(false);

    const third = await app.request(
      `/v1/sessions/${sessionId}/messages?before=${secondBody.oldestSeq}&limit=50`,
      { headers: auth },
    );
    const thirdBody = (await third.json()) as {
      messages: unknown[];
      hasMore: boolean;
      oldestSeq: number;
    };
    expect(thirdBody.messages).toHaveLength(20);
    expect(thirdBody.hasMore).toBe(false);
    expect(thirdBody.oldestSeq).toBe(1);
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

/** 发一条消息并跑完一个回合。mock provider 立刻收尾，只关心副作用时够用 */
async function sendMessage(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
  text: string,
): Promise<Response> {
  return app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ text, clientMessageId: randomUUID() }),
  });
}

describe("会话自动标题", () => {
  it("第一条消息成为标题：trim 后取前 30 字，换行压成空格", async () => {
    const { app, sessions, db } = makeHost();
    const sessionId = await createSession(app);
    const text = `  第一行要说明的话题\n第二行接着写   空格也压掉  ${"尾巴".repeat(10)}  `;

    const res = await sendMessage(app, sessionId, text);
    expect(res.status).toBe(200);

    const title = sessions.get(sessionId)?.title ?? "";
    expect(title).toHaveLength(30);
    // 换行不进标题：列表只显示一行
    expect(title).not.toContain("\n");
    expect(title.startsWith("第一行要说明的话题 第二行")).toBe(true);
    db.close();
  });

  it("第二条消息不覆盖已有标题", async () => {
    const { app, sessions, db } = makeHost();
    const sessionId = await createSession(app);

    await sendMessage(app, sessionId, "第一个话题");
    expect(sessions.get(sessionId)?.title).toBe("第一个话题");

    await sendMessage(app, sessionId, "第二个完全不同的话题");
    expect(sessions.get(sessionId)?.title).toBe("第一个话题");
    db.close();
  });

  it("用户自己起的标题不会被自动标题覆盖", async () => {
    const { app, sessions, db } = makeHost();
    const session = sessions.create({ agentId: "default", title: "我的标题" });

    await sendMessage(app, session.id, "随便说点什么");
    expect(sessions.get(session.id)?.title).toBe("我的标题");
    db.close();
  });

  it("手动改名后，并发到达的首条消息不能把标题覆盖回去", async () => {
    const { app, sessions, db } = makeHost();
    const sessionId = await createSession(app);

    // 模拟用户先改了名，随后首条消息才落库（宿主手里的 session 快照可能是改名前读的）
    sessions.rename(sessionId, "我手动改的名字");
    await sendMessage(app, sessionId, "这是一条来晚的首条消息");

    expect(sessions.get(sessionId)?.title).toBe("我手动改的名字");
    db.close();
  });

  it("占位标题「新对话」当作还没起名，会被第一条消息替换", async () => {
    const { app, sessions, db } = makeHost();
    const session = sessions.create({ agentId: "default", title: "新对话" });

    await sendMessage(app, session.id, "今天天气怎么样");
    expect(sessions.get(session.id)?.title).toBe("今天天气怎么样");
    db.close();
  });

  it("纯空白消息不会把标题写成空串", async () => {
    const { app, sessions, db } = makeHost();
    const sessionId = await createSession(app);

    const res = await sendMessage(app, sessionId, "   ");
    expect(res.status).toBe(200);
    expect(sessions.get(sessionId)?.title).toBeNull();
    db.close();
  });
});
