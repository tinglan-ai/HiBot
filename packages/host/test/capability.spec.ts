import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmEvent } from "@hibot/llm";
import { NO_TOOLS_NOTE, PROBE_TOOL, capabilityCacheKey, classifyProbe, gateToolsByCapability, probeRequestBody } from "../src/capability.js";
import { MODELS_CACHE_FILE, ModelCatalogError, createModelCatalog, readProbeCache } from "../src/model-catalog.js";
import { createModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";
import { TOKEN, auth, makeHost } from "./helpers.js";

const NOW = 1_700_000_000_000;
const verdict = (status: number, bodyText: string) => classifyProbe({ status, bodyText }, NOW);

/**
 * 能力判定的分类规则。
 *
 * 这是整条支线最容易判错的地方：判成"不支持"会让一个其实能调工具的模型
 * 白白失去能力，判成"支持"只是让用户再看一次 400。所以每个状态码一族都写死一个用例。
 */
describe("classifyProbe：2xx 就是支持", () => {
  it("200 普通回复判支持", () => {
    const result = verdict(200, JSON.stringify({ choices: [{ message: { content: "pong" } }] }));
    expect(result).toEqual({ tools: true, reason: "网关接受了带工具的请求", probedAt: NOW });
  });

  it("200 带 tool_calls 也判支持（说明它真的会调）", () => {
    const body = JSON.stringify({
      choices: [{ message: { tool_calls: [{ id: "c1", function: { name: "hibot_probe", arguments: "{}" } }] } }],
    });
    expect(verdict(200, body).tools).toBe(true);
  });

  it("200 空 body 判支持：状态码已经回答了问题", () => {
    expect(verdict(200, "").tools).toBe(true);
  });

  it("200 坏 JSON 也判支持：不因为解不开响应体就否定结论", () => {
    expect(verdict(200, "<html>gateway ok</html>").tools).toBe(true);
  });
});

describe("classifyProbe：只有明确的拒绝才判不支持", () => {
  it("400 invalid request: tools is not supported 判不支持", () => {
    const result = verdict(400, '{"error":{"message":"invalid request: tools is not supported for this model"}}');
    expect(result.tools).toBe(false);
    expect(result.reason).toContain("HTTP 400");
  });

  it("422 unsupported parameter: tools 判不支持", () => {
    const result = verdict(422, '{"error":{"message":"Unsupported parameter: \'tools\'"}}');
    expect(result.tools).toBe(false);
  });

  it("400 说模型不存在时判 unknown：该改的是模型名，不是换个支持工具的模型", () => {
    const result = verdict(400, '{"error":{"message":"model not found: gpt-9"}}');
    expect(result.tools).toBe("unknown");
    expect(result.reason).toContain("模型名");
  });

  it("400 只是提到 tools 但没说拒绝，判 unknown", () => {
    expect(verdict(400, '{"error":{"message":"tools must be an array"}}').tools).toBe("unknown");
  });

  it("400 说 unsupported 却与工具无关，判 unknown", () => {
    expect(verdict(400, '{"error":{"message":"unsupported parameter: temperature"}}').tools).toBe("unknown");
  });
});

describe("classifyProbe：探测本身没成功，一律 unknown", () => {
  it("401 鉴权失败", () => {
    expect(verdict(401, '{"error":"invalid api key"}').tools).toBe("unknown");
  });

  it("403 无权限", () => {
    expect(verdict(403, '{"error":"forbidden"}').tools).toBe("unknown");
  });

  it("429 限流", () => {
    const result = verdict(429, '{"error":"rate limit exceeded"}');
    expect(result.tools).toBe("unknown");
    expect(result.reason).toContain("429");
  });

  it("500 网关自己挂了", () => {
    expect(verdict(500, "internal error").tools).toBe("unknown");
  });

  it("超时（没有拿到任何响应）", () => {
    const result = verdict(0, "网关没有响应（超过 15 秒）");
    expect(result.tools).toBe("unknown");
    expect(result.reason).toContain("15 秒");
  });

  it("空 body 且不是 2xx", () => {
    expect(verdict(502, "").tools).toBe("unknown");
  });
});

describe("探测请求体", () => {
  it("带一个最简单的工具、max_tokens=1、非流式", () => {
    const body = probeRequestBody("m-a");
    expect(body["model"]).toBe("m-a");
    expect(body["max_tokens"]).toBe(1);
    expect(body["stream"]).toBe(false);
    expect(body["tools"]).toEqual([PROBE_TOOL]);
    expect(body["messages"]).toEqual([{ role: "user", content: "ping" }]);
  });

  it("缓存键带 probe: 前缀并区分模型", () => {
    const a = capabilityCacheKey("p1", "http://gw/v1", "abcd1234", "m-a");
    const b = capabilityCacheKey("p1", "http://gw/v1", "abcd1234", "m-b");
    expect(a.startsWith("probe:")).toBe(true);
    expect(a).not.toBe(b);
  });
});

/** 假 provider：把收到的请求原样记下来，不关心内容 */
function recordingProvider(seen: unknown[]): { id: string; chat: (r: never) => AsyncGenerator<LlmEvent, void, void> } {
  return {
    id: "gw",
    async *chat(request: never) {
      seen.push(request);
      yield { type: "done", finishReason: "stop" };
    },
  };
}

describe("gateToolsByCapability：只在确定不支持时降级", () => {
  it("不支持：摘掉 tools，并在系统提示后补一句", async () => {
    const seen: unknown[] = [];
    const gated = gateToolsByCapability(recordingProvider(seen), { tools: false, reason: "r", probedAt: NOW });
    for await (const _ of gated.chat({
      model: "m",
      tools: [PROBE_TOOL],
      messages: [
        { role: "system", content: "你叫小助" },
        { role: "user", content: "hi" },
      ],
    })) {
      // 只为把生成器跑完
    }
    const request = seen[0] as { tools?: unknown; messages: Array<{ role: string; content: string }> };
    expect(request.tools).toBeUndefined();
    expect(request.messages[0]?.content).toContain("你叫小助");
    expect(request.messages[0]?.content).toContain(NO_TOOLS_NOTE);
    expect(request.messages[1]).toEqual({ role: "user", content: "hi" });
  });

  it("没有系统提示时补一条在最前面", async () => {
    const seen: unknown[] = [];
    const gated = gateToolsByCapability(recordingProvider(seen), { tools: false, reason: "r", probedAt: NOW });
    for await (const _ of gated.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
      // 跑完
    }
    const request = seen[0] as { messages: Array<{ role: string; content: string }> };
    expect(request.messages[0]).toEqual({ role: "system", content: NO_TOOLS_NOTE });
    expect(request.messages[1]?.content).toBe("hi");
  });

  it("支持与未知都原样放行（宁可赌一次，也不让能用的模型失去能力）", () => {
    const inner = recordingProvider([]);
    expect(gateToolsByCapability(inner, { tools: true, reason: "r", probedAt: NOW })).toBe(inner);
    expect(gateToolsByCapability(inner, { tools: "unknown", reason: "r", probedAt: NOW })).toBe(inner);
  });
});

/** 真网关：探测请求体长什么样、缓存命不命中，只有走网络才验证得到 */
interface Gateway {
  baseURL: string;
  requests: Array<{ path: string; body: string; authorization: string | undefined }>;
  close(): Promise<void>;
}

interface Seen {
  path: string;
  body: string;
  res: ServerResponse;
}

async function startGateway(handler: (seen: Seen) => void): Promise<Gateway> {
  const requests: Gateway["requests"] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const path = req.url ?? "";
      requests.push({ path, body, authorization: req.headers.authorization });
      handler({ path, body, res });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** 只要请求里带 tools 就 400，不带就正常回一句话：这就是"不支持工具"的网关 */
function toolsRejectingGateway({ body, res }: Seen): void {
  if (body.includes('"tools"')) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid request: tools is not supported", type: "invalid_request_error" } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "我没有工具，但能说话" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
  );
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-capability-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(gateway: { baseURL: string }, catalogOptions: { now?: () => number } = {}) {
  const dataDir = tempDir();
  const secrets = createSecretStore({ dataDir, box: createMemorySecretBox() });
  const runtime = createModelRuntime({ dataDir, secrets });
  const provider = runtime.createProvider({
    name: "测试网关",
    baseURL: gateway.baseURL,
    model: "m-default",
    apiKey: "sk-capability-secret-9876",
  });
  const catalog = createModelCatalog({
    dataDir,
    secrets,
    ...(catalogOptions.now === undefined ? {} : { now: catalogOptions.now }),
  });
  return { dataDir, secrets, runtime, catalog, providerId: provider.id, provider };
}

describe("探测真的发一次带工具的请求，结论进缓存", () => {
  it("请求里带 tool、结论是不支持，24 小时内第二次不再发请求", async () => {
    const gateway = await startGateway(toolsRejectingGateway);
    try {
      const { catalog, providerId } = setup(gateway);
      const first = await catalog.probeCapabilities(providerId);
      expect(first.tools).toBe(false);
      expect(gateway.requests).toHaveLength(1);
      expect(gateway.requests[0]?.path).toBe("/v1/chat/completions");
      // 密钥只进请求头（界面永远看不到明文）：这里只确认它真的带上了
      expect(gateway.requests[0]?.authorization).toMatch(/^Bearer sk-/);
      const sent = JSON.parse(gateway.requests[0]?.body ?? "{}") as {
        tools?: unknown[];
        max_tokens?: number;
        stream?: boolean;
      };
      expect(sent.tools).toHaveLength(1);
      expect(sent.max_tokens).toBe(1);
      expect(sent.stream).toBe(false);

      const second = await catalog.probeCapabilities(providerId);
      expect(second).toEqual(first);
      expect(gateway.requests).toHaveLength(1);

      await catalog.probeCapabilities(providerId, { refresh: true });
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  it("unknown 不写缓存：限流充上额度之后不该再等 24 小时", async () => {
    const gateway = await startGateway(({ res }) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rate limit exceeded" }));
    });
    try {
      const { catalog, providerId, dataDir } = setup(gateway);
      const result = await catalog.probeCapabilities(providerId);
      expect(result.tools).toBe("unknown");
      // 什么都没写：连 probes 分区都不该冒出这条结论
      expect(readProbeCache(dataDir)).toEqual({});
    } finally {
      await gateway.close();
    }
  });

  it("探测结论与模型清单挤在同一份缓存文件里，互不覆盖", async () => {
    const gateway = await startGateway((seen) => {
      if (seen.path.endsWith("/models")) {
        seen.res.writeHead(200, { "content-type": "application/json" });
        seen.res.end(JSON.stringify({ data: [{ id: "m-default" }] }));
        return;
      }
      toolsRejectingGateway(seen);
    });
    try {
      const { catalog, providerId, dataDir } = setup(gateway);
      await catalog.probeCapabilities(providerId);
      await catalog.listModels(providerId, { refresh: true });
      const file = JSON.parse(readFileSync(join(dataDir, MODELS_CACHE_FILE), "utf8")) as {
        entries: Record<string, unknown>;
        probes: Record<string, unknown>;
      };
      expect(Object.keys(file.entries)).toHaveLength(1);
      expect(Object.keys(file.probes)).toHaveLength(1);
      // 反向也要成立：写清单不能把探测结果抹掉（这正是"同一份文件分两个区"的代价）
      expect((await catalog.probeCapabilities(providerId)).tools).toBe(false);
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  it("找不到网关才抛错；没配密钥只回 unknown 加一句原因", async () => {
    const gateway = await startGateway(toolsRejectingGateway);
    try {
      const { catalog, runtime } = setup(gateway);
      const missing = await catalog.probeCapabilities("不存在").catch((e: unknown) => e);
      expect(missing).toBeInstanceOf(ModelCatalogError);
      expect((missing as ModelCatalogError).code).toBe("not_found");

      const noKey = runtime.createProvider({ name: "没密钥", baseURL: gateway.baseURL, model: "m-a" });
      const result = await catalog.probeCapabilities(noKey.id);
      expect(result.tools).toBe("unknown");
      expect(result.reason).toContain("API Key");
      expect(gateway.requests).toHaveLength(0);
    } finally {
      await gateway.close();
    }
  });
});

/**
 * 走一次真实对话，并确认降级之后对话本身没搞坏（仍然拿得到文本）。
 *
 * 这是"降级不能把聊天弄哑"的直接证据：摘 tools 如果弄坏了消息数组，
 * 网关会回 400，这里的断言就炸。
 */
async function chatOnce(runtime: ReturnType<typeof createModelRuntime>, providerId: string): Promise<string> {
  const resolved = runtime.resolve({ providerId });
  if (resolved === null) throw new Error("没解析出模型");
  const events: LlmEvent[] = [];
  for await (const event of resolved.provider.chat({
    model: resolved.model,
    tools: [PROBE_TOOL],
    messages: [
      { role: "system", content: "你叫小助" },
      { role: "user", content: "hi" },
    ],
  })) {
    events.push(event);
  }
  expect(events.some((event) => event.type === "text_delta")).toBe(true);
  return events.map((event) => (event.type === "text_delta" ? event.text : "")).join("");
}

describe("降级：resolve() 按结论决定带不带 tools", () => {
  it("结论是不支持时，出网的请求没有 tools，系统提示里多一句", async () => {
    const gateway = await startGateway(toolsRejectingGateway);
    try {
      const { catalog, runtime, providerId } = setup(gateway);
      expect((await catalog.probeCapabilities(providerId)).tools).toBe(false);
      await chatOnce(runtime, providerId);
      const sent = JSON.parse(gateway.requests[1]?.body ?? "{}") as {
        tools?: unknown;
        messages: Array<{ role: string; content: string }>;
      };
      expect(sent.tools).toBeUndefined();
      expect(sent.messages[0]?.content).toContain(NO_TOOLS_NOTE);
    } finally {
      await gateway.close();
    }
  });

  it("结论是支持时照旧带 tools", async () => {
    // 探测是非流式的、回合是流式的：靠 stream 字段把两条路分开
    const gateway = await startGateway(({ body, res }) => {
      if (body.includes('"stream":true')) {
        toolsRejectingGateway({ path: "", body: "", res });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "pong" } }] }));
    });
    try {
      const { catalog, runtime, providerId } = setup(gateway);
      expect((await catalog.probeCapabilities(providerId)).tools).toBe(true);
      await chatOnce(runtime, providerId);
      const sent = JSON.parse(gateway.requests[1]?.body ?? "{}") as { tools?: unknown[] };
      expect(sent.tools).toHaveLength(1);
    } finally {
      await gateway.close();
    }
  });
});

describe("POST /v1/settings/providers/:id/probe", () => {
  it("200 回结论；找不到网关 404", async () => {
    const gateway = await startGateway(toolsRejectingGateway);
    try {
      const host = makeHost({ provider: null, dataDir: tempDir() });
      const provider = host.model.createProvider({
        name: "测试网关",
        baseURL: gateway.baseURL,
        model: "m-default",
        apiKey: "sk-capability-secret-9876",
      });
      const ok = await host.app.request(`/v1/settings/providers/${provider.id}/probe`, {
        method: "POST",
        headers: auth,
      });
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { tools: unknown; reason: string; probedAt: number };
      expect(body.tools).toBe(false);
      expect(typeof body.probedAt).toBe("number");

      const missing = await host.app.request("/v1/settings/providers/不存在/probe", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(missing.status).toBe(404);
    } finally {
      await gateway.close();
    }
  });
});
