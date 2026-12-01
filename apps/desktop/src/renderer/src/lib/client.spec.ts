import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "./client.js";

/**
 * 事件流的边界：
 * 1. 对端把流关了，必须报断线——否则界面一直显示"已连接"；
 * 2. 报完要自己重连，并带 last-event-id 续传，否则断线期间的事件永久丢失；
 * 3. 重试期间不重复弹错，连上之后要靠 onOpen 把界面切回在线；
 * 4. 宿主重启（实例 id 变了）时 onOpen 要报 restarted，并把旧实例的续传位置清掉；
 * 5. 我们自己取消订阅（组件卸载）时不能报、也不能再重试。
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

/** 宿主连接后发的注释帧：实例 id 换了就说明宿主重启过 */
const connectedFrame = (instanceId: string): string => `: connected ${instanceId}\n\n`;

const completedFrame = (seqAt: number): string =>
  eventFrame({ type: "message.completed", seq: seqAt, at: 1, sessionId: "s1", messageId: "m1", usage: null });

/** 缺 usage 的 message.completed：宿主一定会带（可以是 null），少了就是坏帧 */
const brokenFrame = (seqAt: number): string =>
  eventFrame({ type: "message.completed", seq: seqAt, at: 1, sessionId: "s1", messageId: "m1" });

/**
 * fetch 桩：按调用序号给响应（每次都得新建 Response，body 只能读一次），
 * 顺手记下每个请求的 last-event-id 头——续传位置就是这么验的。
 */
function stubFetch(response: (call: number) => Response): Array<string | null> {
  const lastEventIds: Array<string | null> = [];
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    lastEventIds.push(new Headers(init?.headers).get("last-event-id"));
    return Promise.resolve(response(lastEventIds.length));
  });
  return lastEventIds;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("事件流断线", () => {
  it("对端关掉流时要报断线，不能让界面一直显示已连接", async () => {
    stubFetch(() => sseResponse([]));
    const onError = vi.fn<(message: string) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(() => {}, onError);

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[0]).toContain("连接已断开");
    unsubscribe();
  });

  it("主动取消订阅（组件卸载）不算断线：不弹错、也不重连", async () => {
    const lastEventIds = stubFetch(() => sseResponse([connectedFrame("host-a")]));
    const onError = vi.fn<(message: string) => void>();
    const onOpen = vi.fn<(info: { restarted: boolean }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(() => {}, onError, onOpen);
    unsubscribe();

    // 退避第一拍是 1s：等过它，确认没有第二次请求
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(lastEventIds).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    // 退订后不该再对外宣布"连上了"，否则界面会莫名其妙回到在线
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("流里的正常帧仍然解析并派发", async () => {
    stubFetch(() => sseResponse([completedFrame(1)]));
    const onEvent = vi.fn<(event: { type: string; messageId?: string }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {});

    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    expect(onEvent.mock.calls[0]?.[0]).toMatchObject({ type: "message.completed", messageId: "m1" });
    unsubscribe();
  });
});

describe("不合契约的事件帧", () => {
  it("坏帧被丢弃：不派发，它的 seq 也不当续传位置", async () => {
    const lastEventIds = stubFetch((call) =>
      sseResponse(call === 1 ? [connectedFrame("host-a"), brokenFrame(100)] : [connectedFrame("host-a")]),
    );
    const onEvent = vi.fn<(event: { type: string }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {});

    await vi.waitFor(() => expect(lastEventIds).toHaveLength(2), { timeout: 3000 });
    expect(onEvent).not.toHaveBeenCalled();
    // 坏帧的 seq=100 要是被记成进度，下次续传会让宿主跳过 100 之后的全部真事件
    expect(lastEventIds[1]).toBeNull();
    unsubscribe();
  });

  it("好帧在前、坏帧在后：续传位置停在上一条好帧", async () => {
    const lastEventIds = stubFetch((call) =>
      sseResponse(
        call === 1
          ? [connectedFrame("host-a"), completedFrame(3), brokenFrame(99)]
          : [connectedFrame("host-a")],
      ),
    );
    const onEvent = vi.fn<(event: { seq: number }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {});

    await vi.waitFor(() => expect(lastEventIds).toHaveLength(2), { timeout: 3000 });
    expect(lastEventIds[1]).toBe("3");
    expect(onEvent).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("不认识的事件类型不派发（旧宿主 + 新 UI 时多出来的分支）", async () => {
    const unknown = eventFrame({ type: "message.rewound", seq: 5, at: 1, sessionId: "s1" });
    const lastEventIds = stubFetch((call) =>
      sseResponse(call === 1 ? [connectedFrame("host-a"), unknown] : [connectedFrame("host-a")]),
    );
    const onEvent = vi.fn<(event: { type: string }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {});

    await vi.waitFor(() => expect(lastEventIds).toHaveLength(2), { timeout: 3000 });
    expect(onEvent).not.toHaveBeenCalled();
    expect(lastEventIds[1]).toBeNull();
    unsubscribe();
  });
});

describe("历史消息分页", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const pageBody = { messages: [], hasMore: true, oldestSeq: 71 };

  it("带 limit 请求最近一页，返回 hasMore 与 oldestSeq", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      calls.push(url);
      return Promise.resolve(
        new Response(JSON.stringify(pageBody), { status: 200, headers: { "content-type": "application/json" } }),
      );
    });

    const page = await createClient("http://127.0.0.1:1", "t").listMessages("s 1", { limit: 50 });
    // sessionId 要编码：不编码时空格/斜杠会把路径拆错
    expect(calls[0]).toBe("http://127.0.0.1:1/v1/sessions/s%201/messages?limit=50");
    expect(page).toEqual(pageBody);
  });

  it("翻更早时把 before 与 limit 一起放进查询串", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      calls.push(url);
      return Promise.resolve(
        new Response(JSON.stringify(pageBody), { status: 200, headers: { "content-type": "application/json" } }),
      );
    });

    await createClient("http://127.0.0.1:1", "t").listMessages("s1", { before: 42, limit: 20 });
    expect(calls[0]).toBe("http://127.0.0.1:1/v1/sessions/s1/messages?before=42&limit=20");
  });
});

describe("模型清单请求", () => {
  it("按网关 id 请求 /models，refresh 带 query，响应原样返回", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      urls.push(url);
      return Promise.resolve(
        new Response(
          JSON.stringify({ models: ["m-a", "m-b"], fetchedAt: 123, fromCache: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    const client = createClient("http://127.0.0.1:1", "t");

    const first = await client.listProviderModels("p 1");
    expect(urls[0]).toBe("http://127.0.0.1:1/v1/settings/providers/p%201/models");
    expect(first).toEqual({ models: ["m-a", "m-b"], fetchedAt: 123, fromCache: true });

    await client.listProviderModels("p1", true);
    expect(urls[1]).toBe("http://127.0.0.1:1/v1/settings/providers/p1/models?refresh=1");
  });

  it("宿主拒绝时把 detail 原样抛给界面（409 未配密钥）", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify({ detail: "还没填 API Key" }), {
          status: 409,
          headers: { "content-type": "application/problem+json" },
        }),
      ),
    );
    await expect(createClient("http://127.0.0.1:1", "t").listProviderModels("p1")).rejects.toThrow("还没填 API Key");
  });
});

describe("上下文设置客户端接口", () => {
  it("GET/PUT 使用上下文设置端点并持久化布尔开关", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push(init === undefined ? { url } : { url, init });
      const enabled = init?.method === "PUT";
      return Promise.resolve(new Response(JSON.stringify({ compactionEnabled: enabled }), { status: 200 }));
    });
    const client = createClient("http://127.0.0.1:1", "t");

    await expect(client.getContextSettings()).resolves.toEqual({ compactionEnabled: false });
    await expect(client.setContextSettings(true)).resolves.toEqual({ compactionEnabled: true });

    expect(calls[0]?.url).toBe("http://127.0.0.1:1/v1/settings/context");
    expect(calls[1]?.url).toBe("http://127.0.0.1:1/v1/settings/context");
    expect(calls[1]?.init).toMatchObject({ method: "PUT", body: JSON.stringify({ compactionEnabled: true }) });
  });
});

describe("技能客户端接口", () => {
  it("list/get 使用正确 URL，并编码 agentId 与 skill id", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push(init === undefined ? { url } : { url, init });
      const body = url.includes("/v1/skills/one%2Ftwo")
        ? { id: "one/two", name: "技能", description: "", tags: [], tools: [], bodyBytes: 0, valid: true, body: "正文", references: [], path: "/tmp/SKILL.md" }
        : { skills: [] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });
    const client = createClient("http://127.0.0.1:1", "t");

    await client.listSkills("agent 1");
    await client.getSkill("one/two");

    expect(calls[0]?.url).toBe("http://127.0.0.1:1/v1/skills?agentId=agent%201");
    expect(calls[1]?.url).toBe("http://127.0.0.1:1/v1/skills/one%2Ftwo");
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[1]?.init?.method).toBeUndefined();
  });

  it("enable 发送 POST body，disable/remove 发送 DELETE 并接受 204 空体", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push(init === undefined ? { url } : { url, init });
      if (init?.method === "POST") return Promise.resolve(new Response(JSON.stringify({ enabled: true }), { status: 200 }));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = createClient("http://127.0.0.1:1", "t");

    await expect(client.enableSkill("guide", "agent-1")).resolves.toBe(true);
    await expect(client.disableSkill("guide", "agent 1")).resolves.toBeUndefined();
    await expect(client.removeSkill("guide")).resolves.toBeUndefined();

    expect(calls[0]?.url).toBe("http://127.0.0.1:1/v1/skills/guide/enable");
    expect(calls[0]?.init).toMatchObject({ method: "POST", body: JSON.stringify({ agentId: "agent-1", enabled: true }) });
    expect(calls[1]?.url).toBe("http://127.0.0.1:1/v1/skills/guide/enable?agentId=agent+1");
    expect(calls[1]?.init?.method).toBe("DELETE");
    expect(calls[2]?.url).toBe("http://127.0.0.1:1/v1/skills/guide");
    expect(calls[2]?.init?.method).toBe("DELETE");
  });

  it("import 发送 files body，并把 HTTP 错误保留为 ApiError 状态码", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push(init === undefined ? { url } : { url, init });
      return Promise.resolve(new Response(JSON.stringify({ detail: "这个技能已经存在。" }), { status: 409 }));
    });
    const files = [{ path: "guide/SKILL.md", content: "---\\nname: guide\\n---\\n正文" }];
    const error = await clientImportError(files);
    expect(error).toMatchObject({ status: 409 });
    expect(error.message).toContain("这个技能已经存在");
    expect(calls[0]?.url).toBe("http://127.0.0.1:1/v1/skills/import");
    expect(calls[0]?.init).toMatchObject({ method: "POST", body: JSON.stringify({ files }) });
  });
});

async function clientImportError(files: Array<{ path: string; content: string }>): Promise<Error & { status?: number }> {
  try {
    await createClient("http://127.0.0.1:1", "t").importSkill(files);
    throw new Error("expected importSkill to fail");
  } catch (error) {
    return error as Error & { status?: number };
  }
}

describe("断线自动重连", () => {
  it("重连带 last-event-id 续传，onOpen 让界面恢复在线", async () => {
    const lastEventIds = stubFetch((call) =>
      sseResponse(call === 1 ? [connectedFrame("host-a"), completedFrame(7)] : [connectedFrame("host-a")]),
    );
    const onEvent = vi.fn<(event: { seq: number }) => void>();
    const onOpen = vi.fn<(info: { restarted: boolean }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {}, onOpen);

    await vi.waitFor(() => expect(lastEventIds).toHaveLength(2), { timeout: 3000 });
    expect(lastEventIds[0]).toBeNull(); // 首次连接没有进度可续，不能带 "0"
    expect(lastEventIds[1]).toBe("7"); // 续传位置 = 已收到事件的 seq
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2), { timeout: 3000 });
    // 同一个实例：只是断了根连接，不能让界面把事件水位归零
    expect(onOpen.mock.calls[0]?.[0]).toEqual({ restarted: false });
    expect(onOpen.mock.calls[1]?.[0]).toEqual({ restarted: false });
    expect(onEvent).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("连不上宿主时只报一次断线，重试期间不重复弹错", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", () => {
      attempts += 1;
      return Promise.reject(new Error("ECONNREFUSED"));
    });
    const onError = vi.fn<(message: string) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(() => {}, onError);

    // 等到第二次重试真发生（退避 1s），才证明"重试了、但没有再报一次"
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(onError).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("宿主重启（实例 id 变了）时 onOpen 报 restarted，并清掉旧实例的续传位置", async () => {
    const lastEventIds = stubFetch((call) => {
      if (call === 1) return sseResponse([connectedFrame("host-a"), completedFrame(9)]);
      if (call === 2) return sseResponse([connectedFrame("host-b")]);
      return sseResponse([connectedFrame("host-b"), completedFrame(1)]);
    });
    const onEvent = vi.fn<(event: { seq: number }) => void>();
    const onOpen = vi.fn<(info: { restarted: boolean }) => void>();

    const unsubscribe = createClient("http://127.0.0.1:1", "t").subscribe(onEvent, () => {}, onOpen);

    // 第二次连接才拿到新实例的 id：这时才知道宿主重启了
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(onOpen.mock.calls[0]?.[0]).toEqual({ restarted: false });
    expect(onOpen.mock.calls[1]?.[0]).toEqual({ restarted: true });
    expect(lastEventIds[1]).toBe("9"); // 重启前还在用旧实例的进度

    // 新实例的 seq 从 1 重新计数：旧进度 9 必须被清掉，否则下一次续传会把新事件全跳过
    await vi.waitFor(() => expect(lastEventIds).toHaveLength(3), { timeout: 3000 });
    expect(lastEventIds[2]).toBeNull();
    // 新纪元的小 seq 事件照常派发（客户端不做丢弃，水位归零交给 chatReducer）
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(onEvent.mock.calls[1]?.[0]).toMatchObject({ seq: 1 });

    unsubscribe();
  });
});
