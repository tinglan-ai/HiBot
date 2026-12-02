import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenAiCompatibleProvider, type LlmEvent, type LlmProvider } from "@hibot/llm";
import {
  NO_TOOLS_NOTE,
  PROBE_TOOL,
  capabilityCacheKey,
  classifyProbe,
  classifyReasoningProbe,
  classifyStreamProbe,
  gateToolsByCapability,
  nonStreamFetch,
  probeReasoningRequestBody,
  probeRequestBody,
  probeStreamRequestBody,
} from "../src/capability.js";
import { readProvidersConfig } from "../src/config.js";
import { MODELS_CACHE_FILE, ModelCatalogError, createModelCatalog, keySuffixOf, readProbeCache } from "../src/model-catalog.js";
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

/** 只有工具那一项结论的 capabilities：流式与思考一律 unknown（旧条目/没测出来的形状） */
const TOOLS_ONLY = { stream: "unknown", reasoning: "unknown" } as const;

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
    const gated = gateToolsByCapability(recordingProvider(seen), { tools: false, ...TOOLS_ONLY, embeddings: "unknown", reason: "r", probedAt: NOW });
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
    const gated = gateToolsByCapability(recordingProvider(seen), { tools: false, ...TOOLS_ONLY, embeddings: "unknown", reason: "r", probedAt: NOW });
    for await (const _ of gated.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
      // 跑完
    }
    const request = seen[0] as { messages: Array<{ role: string; content: string }> };
    expect(request.messages[0]).toEqual({ role: "system", content: NO_TOOLS_NOTE });
    expect(request.messages[1]?.content).toBe("hi");
  });

  it("支持与未知都原样放行（宁可赌一次，也不让能用的模型失去能力）", () => {
    const inner = recordingProvider([]);
    expect(gateToolsByCapability(inner, { tools: true, ...TOOLS_ONLY, embeddings: "unknown", reason: "r", probedAt: NOW })).toBe(inner);
    expect(gateToolsByCapability(inner, { tools: "unknown", ...TOOLS_ONLY, embeddings: "unknown", reason: "r", probedAt: NOW })).toBe(inner);
  });
});

/**
 * 流式的判定规则。
 *
 * 比工具那条多一条证据：响应头。也正因为如此，"2xx + 整块 JSON"要把判成**不支持**——
 * 那种网关是把流式悄悄降级了，宿主再按流式发只会拿到一整块 JSON 解析失败，
 * 也就是"整轮对话失败"那个用户完全看不懂的现象。
 */
describe("classifyStreamProbe：事件流是真的，整块 JSON 等于悄悄降级", () => {
  it("2xx + text/event-stream 判支持", () => {
    const result = classifyStreamProbe({ status: 200, contentType: "text/event-stream", bodyText: 'data: {"choices":[]}\n\n' });
    expect(result).toEqual({ stream: true, streamReason: "网关按事件流返回（text/event-stream）" });
  });

  it("2xx 漏设 content-type，但首字节是 data: 也判支持", () => {
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content: "pong" } }] })}\n\n`;
    expect(classifyStreamProbe({ status: 200, contentType: "", bodyText: body }).stream).toBe(true);
  });

  it("2xx 但回整块 JSON：判不支持（网关收下了 stream 又悄悄降级）", () => {
    const result = classifyStreamProbe(
      { status: 200, contentType: "application/json", bodyText: JSON.stringify({ choices: [{ message: { content: "pong" } }] }) },
    );
    expect(result.stream).toBe(false);
    expect(result.streamReason).toContain("整块 JSON");
  });

  it("400 明确说 stream 不支持 → 不支持", () => {
    const result = classifyStreamProbe(
      { status: 400, contentType: "application/json", bodyText: '{"error":{"message":"Unsupported parameter: stream"}}' },
    );
    expect(result.stream).toBe(false);
    expect(result.streamReason).toContain("HTTP 400");
  });

  it("400 说模型不存在 → unknown：该改的是模型名，不是换网关", () => {
    const result = classifyStreamProbe(
      { status: 400, contentType: "application/json", bodyText: '{"error":{"message":"model not found: gpt-9"}}' },
    );
    expect(result.stream).toBe("unknown");
    expect(result.streamReason).toContain("模型名");
  });

  it("400 只是提到 stream 但没说拒绝，判 unknown", () => {
    const result = classifyStreamProbe(
      { status: 400, contentType: "application/json", bodyText: '{"error":{"message":"stream must be a boolean"}}' },
    );
    expect(result.stream).toBe("unknown");
  });

  it("429、5xx、超时、看不懂的 2xx 一律 unknown（unknown 照旧走流式）", () => {
    for (const response of [
      { status: 429, contentType: "application/json", bodyText: '{"error":"rate limit exceeded"}' },
      { status: 500, contentType: "", bodyText: "internal error" },
      { status: 0, contentType: "", bodyText: "网关没有响应（超过 15 秒）" },
      { status: 200, contentType: "text/html", bodyText: "<html>gateway ok</html>" },
    ]) {
      expect(classifyStreamProbe(response).stream).toBe("unknown");
    }
  });

  it("探测请求体：stream 打开、max_tokens=1、不夹工具", () => {
    const body = probeStreamRequestBody("m-a");
    expect(body["model"]).toBe("m-a");
    expect(body["stream"]).toBe(true);
    expect(body["max_tokens"]).toBe(1);
    // 带上 tools 会给网关多一个拒绝的理由，把"不支持流式"错判成"不支持工具"
    expect(body["tools"]).toBeUndefined();
    expect(body["messages"]).toEqual([{ role: "user", content: "ping" }]);
  });
});

/**
 * 第三项：思考内容。
 *
 * 这一项判错不会让对话失败（false 什么都不改），但它是"用户以为会看到思考摘要、结果一片空白"
 * 的来源，所以每个状态码一族也各写一个用例：能证明"字段会出现"的只有 2xx + 非空字段。
 */
const reasoningVerdict = (status: number, bodyText: string) => classifyReasoningProbe({ status, bodyText });

describe("classifyReasoningProbe：回包里有非空思考字段才算支持", () => {
  it("200 且 reasoning_content 非空判支持（DeepSeek/GLM/Qwen/Kimi 的叫法）", () => {
    const body = JSON.stringify({
      choices: [{ message: { content: "答案是 42", reasoning_content: "先算再说" }, finish_reason: "stop" }],
    });
    const result = reasoningVerdict(200, body);
    expect(result.reasoning).toBe(true);
    expect(result.reasoningReason).toContain("reasoning_content");
  });

  it("200 且 reasoning 非空也判支持（OpenAI 的叫法）", () => {
    const body = JSON.stringify({ choices: [{ delta: { reasoning: "想一想", content: "好" } }] });
    expect(reasoningVerdict(200, body).reasoning).toBe(true);
  });

  it("200 是正常对话但没有那个字段：判不支持（不是探测失败）", () => {
    const body = JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] });
    const result = reasoningVerdict(200, body);
    expect(result.reasoning).toBe(false);
    expect(result.reasoningReason).toContain("没有思考字段");
  });

  it("200 但字段是空串/null：判不支持（空串不是思考内容）", () => {
    expect(reasoningVerdict(200, JSON.stringify({ choices: [{ message: { reasoning_content: "" } }] })).reasoning).toBe(false);
    expect(reasoningVerdict(200, JSON.stringify({ choices: [{ message: { reasoning_content: null } }] })).reasoning).toBe(false);
  });

  it("200 但网关无视 stream:false 回了事件流：帧里的思考字段照样认", () => {
    const body =
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "想" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: { content: "说" } }] })}\n\n` +
      "data: [DONE]\n\n";
    expect(reasoningVerdict(200, body).reasoning).toBe(true);
  });

  it("200 但响应不像对话回包（网关 HTML 页、空 body）：unknown，不说死", () => {
    expect(reasoningVerdict(200, "<html>gateway ok</html>").reasoning).toBe("unknown");
    expect(reasoningVerdict(200, "").reasoning).toBe("unknown");
  });

  it("400 明确说 reasoning 不被支持 → 不支持", () => {
    const result = reasoningVerdict(400, JSON.stringify({ error: { message: "unsupported parameter: reasoning_effort" } }));
    expect(result.reasoning).toBe(false);
    expect(result.reasoningReason).toContain("HTTP 400");
  });

  it("400 只是提到 reasoning 却没说拒绝 → unknown（不替网关下结论）", () => {
    const result = reasoningVerdict(400, JSON.stringify({ error: { message: "reasoning models require max_tokens >= 1024" } }));
    expect(result.reasoning).toBe("unknown");
  });

  it("400 说模型不存在 → unknown：该改的是模型名", () => {
    const result = reasoningVerdict(400, JSON.stringify({ error: { message: "model not found: gpt-9" } }));
    expect(result.reasoning).toBe("unknown");
    expect(result.reasoningReason).toContain("模型名");
  });

  it("429、5xx、超时、鉴权失败一律 unknown", () => {
    expect(reasoningVerdict(429, JSON.stringify({ error: "rate limit exceeded" })).reasoning).toBe("unknown");
    expect(reasoningVerdict(500, "internal error").reasoning).toBe("unknown");
    expect(reasoningVerdict(0, "网关没有响应（超过 15 秒）").reasoning).toBe("unknown");
    expect(reasoningVerdict(401, JSON.stringify({ error: "invalid api key" })).reasoning).toBe("unknown");
  });

  it("探测请求体：max_tokens=64（思考模型在小上限下会空回）、不夹工具、非流式", () => {
    const body = probeReasoningRequestBody("m-a");
    expect(body["model"]).toBe("m-a");
    expect(body["max_tokens"]).toBe(64);
    expect(body["stream"]).toBe(false);
    // 夹带 tools 会把"不思考"错判成"不支持工具"：三项分成三次请求的原因
    expect(body["tools"]).toBeUndefined();
    expect(body["messages"]).toEqual([{ role: "user", content: "ping" }]);
  });
});
/**
 * 降级的传输层：把 stream:true 改成 false，再把整块回包摊成一条事件流。
 *
 * 这里直接拿**真的适配器**去解析转换后的响应：要证明的正是"内核看到的还是同一条通道"，
 * 自己造一个事件序列去比对等于什么都没证明。
 */
/** 一次普通的 JSON 回包（非流式） */
const reply = (body: unknown): typeof fetch => async () =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** 把 provider 的整个事件序列收下来：降级后"内核拿到的还是同一条通道"要靠它证明 */
async function collect(provider: LlmProvider): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const event of provider.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
    events.push(event);
  }
  return events;
}

describe("nonStreamFetch：改发非流式，整块回包变成一个大 delta", () => {
  it("出网的 stream 被改成 false，文本照样是一串 text_delta", async () => {
    const seen: string[] = [];
    const inner: typeof fetch = async (_input, init) => {
      seen.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ choices: [{ message: { content: "一次说完" }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const provider = createOpenAiCompatibleProvider({
      id: "gw",
      baseURL: "http://gw/v1",
      apiKey: "k",
      fetchImpl: nonStreamFetch(inner),
    });
    const events = await collect(provider);
    expect((JSON.parse(seen[0] ?? "{}") as { stream?: boolean }).stream).toBe(false);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([{ type: "text_delta", text: "一次说完" }]);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });

  it("非流式回包里的 tool_calls 照样摊成工具事件（工具循环不用改）", async () => {
    const provider = createOpenAiCompatibleProvider({
      id: "gw",
      baseURL: "http://gw/v1",
      apiKey: "k",
      fetchImpl: nonStreamFetch(
        reply({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"a"}' } }],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      ),
    });
    const events = await collect(provider);
    expect(events).toContainEqual({ type: "tool_call_start", index: 0, id: "c1", name: "read_file" });
    expect(events).toContainEqual({ type: "tool_call_delta", index: 0, argumentsDelta: '{"path":"a"}' });
    expect(events).toContainEqual({ type: "tool_call_end", index: 0 });
  });

  it("网关无视 stream:false 仍然回事件流时，原样放过去（不重复解析一遍）", async () => {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "还是流" } }] })}\n\ndata: [DONE]\n\n`;
    const provider = createOpenAiCompatibleProvider({
      id: "gw",
      baseURL: "http://gw/v1",
      apiKey: "k",
      fetchImpl: nonStreamFetch(async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })),
    });
    const events = await collect(provider);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([{ type: "text_delta", text: "还是流" }]);
  });

  it("非 2xx 原样交给适配器：错误里仍然有状态码", async () => {
    const provider = createOpenAiCompatibleProvider({
      id: "gw",
      baseURL: "http://gw/v1",
      apiKey: "k",
      fetchImpl: nonStreamFetch(async () => new Response("nope", { status: 500 })),
    });
    const events = await collect(provider);
    const error = events[0];
    expect(error?.type).toBe("error");
    expect(error?.type === "error" ? error.message : "").toContain("500");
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
    apiKey: "sk-e2edummykeydonotuse0123456789012345",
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
      // 四项能力 = 四次极小请求：先 tools，再 stream、reasoning、embeddings
      expect(gateway.requests).toHaveLength(4);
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
      // 第二个请求问的是流式：不带工具，stream 打开
      const streamSent = JSON.parse(gateway.requests[1]?.body ?? "{}") as { stream?: boolean; tools?: unknown };
      expect(streamSent.stream).toBe(true);
      expect(streamSent.tools).toBeUndefined();
      /*
       * 第三个请求问的是思考：同样不夹工具（夹了就把"不思考"错判成"不支持工具"），
       * max_tokens 是三项里唯一更大的一个——思考模型在小上限下会直接空回，
       * 那时"没有 reasoning_content"是没轮到它说，不是它不会有这个字段。
       */
      const reasoningSent = JSON.parse(gateway.requests[2]?.body ?? "{}") as {
        max_tokens?: number;
        stream?: boolean;
        tools?: unknown;
      };
      expect(reasoningSent.max_tokens).toBe(64);
      expect(reasoningSent.stream).toBe(false);
      expect(reasoningSent.tools).toBeUndefined();
      // 这个网关只回文本、从不说思考：结论是不支持，而不是"没测出来"
      expect(first.reasoning).toBe(false);

      const second = await catalog.probeCapabilities(providerId);
      expect(second).toEqual(first);
      expect(gateway.requests).toHaveLength(4);

      await catalog.probeCapabilities(providerId, { refresh: true });
      expect(gateway.requests).toHaveLength(8);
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
      // 探测 4 次 + 拉清单 1 次
      expect(gateway.requests).toHaveLength(5);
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
      // 探测占掉三个请求，最后一条才是这一轮对话
      const sent = JSON.parse(gateway.requests.at(-1)?.body ?? "{}") as {
        tools?: unknown;
        messages: Array<{ role: string; content: string }>;
      };
      expect(sent.tools).toBeUndefined();
      expect(sent.messages[0]?.content).toContain(NO_TOOLS_NOTE);
      /*
       * reasoning: false 也**不许改请求**：OpenAI 兼容协议没有统一的"关掉思考"参数
       * （reasoning_effort / enable_thinking 各网关不一样），乱加一个就是给网关多一个回 400 的理由。
       */
      const request = JSON.parse(gateway.requests.at(-1)?.body ?? "{}") as Record<string, unknown>;
      expect(request["reasoning_effort"]).toBeUndefined();
      expect(request["enable_thinking"]).toBeUndefined();
      expect(request["thinking"]).toBeUndefined();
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
      const sent = JSON.parse(gateway.requests.at(-1)?.body ?? "{}") as { tools?: unknown[] };
      expect(sent.tools).toHaveLength(1);
    } finally {
      await gateway.close();
    }
  });
});

/**
 * 会思考的网关：非流式探测里只要 max_tokens 给够，就在回包里透出 reasoning_content。
 *
 * 用 max_tokens 区分两次非流式探测（问工具那次是 1，问思考那次是 64）：只有后者给思考内容。
 *
 * content 特意塞到 300 字：真实回包里 reasoning_content 排在 content 之后，
 * 头部元数据 + 这句 content 就把字段推到 200 字以外了。探测若只保留前 200 字的响应体，
 * 这里会读成"没有思考"——这条 padding 钉的就是那个截断。
 */
function thinkingGateway({ body, res }: Seen): void {
  if (body.includes('"stream":true')) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "会思考的模型" } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n",
    );
    return;
  }
  let maxTokens: number | undefined;
  try {
    maxTokens = (JSON.parse(body) as { max_tokens?: number }).max_tokens;
  } catch {
    maxTokens = undefined;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: maxTokens === 64 ? "pong".repeat(75) : "pong",
            ...(maxTokens === 64 ? { reasoning_content: "先想一想再回答" } : {}),
          },
          finish_reason: "stop",
        },
      ],
    }),
  );
}

describe("思考那一项只进徽标，不改请求", () => {
  it("探到思考内容就是 true，但出网的请求里不会多出任何开关思考的参数", async () => {
    const gateway = await startGateway(thinkingGateway);
    try {
      const { catalog, runtime, providerId } = setup(gateway);
      const caps = await catalog.probeCapabilities(providerId);
      expect(caps.tools).toBe(true);
      expect(caps.stream).toBe(true);
      expect(caps.reasoning).toBe(true);
      expect(caps.reasoningReason).toContain("reasoning_content");

      await chatOnce(runtime, providerId);
      const sent = JSON.parse(gateway.requests.at(-1)?.body ?? "{}") as Record<string, unknown>;
      /*
       * 这一条钉的是产品决定，不是实现细节：整条链路只有两种改形状的降级（摘 tools、改 stream），
       * 思考这一项永远不改。哪天有人"顺手"加上 reasoning_effort 试试，这里会红。
       */
      expect(sent["reasoning_effort"]).toBeUndefined();
      expect(sent["enable_thinking"]).toBeUndefined();
      expect(sent["thinking"]).toBeUndefined();
    } finally {
      await gateway.close();
    }
  });
});

/**
 * 收下 tools、也收下 stream:true，但**从不说话事件流**：整块 JSON 是它唯一的形状。
 *
 * 这正是"网关把流式悄悄降级了"的现场：宿主照旧按流式发，边界上拿到的是一块
 * JSON 而不是 data: 帧，用户看到的是整轮对话失败。
 */
function streamDowngradingGateway({ body, res }: Seen): void {
  let maxTokens: number | undefined;
  try {
    maxTokens = (JSON.parse(body) as { max_tokens?: number }).max_tokens;
  } catch {
    maxTokens = undefined;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      // 探测（max_tokens=1）回一句废话；真对话回一句话，好让断言看得出走的是哪条路
      choices: [{ message: { content: maxTokens === 1 ? "pong" : "一次性说完的话" }, finish_reason: "stop" }],
    }),
  );
}

describe("降级：已知不支持流式时，整轮对话仍然有回复", () => {
  it("结论是 stream:false → 出网请求 stream:false，整块回包变成一个 delta", async () => {
    const gateway = await startGateway(streamDowngradingGateway);
    try {
      const { catalog, runtime, providerId } = setup(gateway);
      const caps = await catalog.probeCapabilities(providerId);
      // 两项结论可能相反：能调工具，但流式被降级了
      expect(caps.tools).toBe(true);
      expect(caps.stream).toBe(false);
      expect(caps.streamReason).toContain("整块 JSON");
      // 结论有依据：第二个探测请求真的是流式的（否则这条结论是瞎判的）
      expect((JSON.parse(gateway.requests[1]?.body ?? "{}") as { stream?: boolean }).stream).toBe(true);

      const text = await chatOnce(runtime, providerId);
      expect(text).toBe("一次性说完的话");
      const sent = JSON.parse(gateway.requests.at(-1)?.body ?? "{}") as { stream?: boolean; tools?: unknown[] };
      expect(sent.stream).toBe(false);
      // 流式降级不影响工具那项：tools 支持，照旧带着
      expect(sent.tools).toHaveLength(1);
    } finally {
      await gateway.close();
    }
  });
});

describe("缓存兼容：旧条目只有 tools 一项", () => {
  it("stream 读成 unknown，出网照旧是流式——没测过就不替用户降级", async () => {
    const gateway = await startGateway(({ res }) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "旧结论也照常聊" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    try {
      const { dataDir, runtime, providerId } = setup(gateway);
      const config = readProvidersConfig(dataDir).providers[0];
      if (config === undefined) throw new Error("网关没写进配置");
      const key = capabilityCacheKey(providerId, config.baseURL, keySuffixOf(config), config.model);
      // 上一版探测只写 tools：把磁盘上的缓存伪造成那个形状
      writeFileSync(
        join(dataDir, MODELS_CACHE_FILE),
        JSON.stringify({
          version: 1,
          entries: {},
          probes: { [key]: { tools: true, reason: "网关接受了带工具的请求", probedAt: NOW } },
        }),
      );

      const loaded = readProbeCache(dataDir)[key];
      expect(loaded?.tools).toBe(true);
      // 旧条目缺这一项 = 不知道，不是"不支持"
      expect(loaded?.stream).toBe("unknown");

      await chatOnce(runtime, providerId);
      expect((JSON.parse(gateway.requests.at(-1)?.body ?? "{}") as { stream?: boolean }).stream).toBe(true);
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
        apiKey: "sk-e2edummykeydonotuse0123456789012345",
      });
      const ok = await host.app.request(`/v1/settings/providers/${provider.id}/probe`, {
        method: "POST",
        headers: auth,
      });
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { tools: unknown; stream: unknown; reason: string; probedAt: number };
      expect(body.tools).toBe(false);
      // 这一次探测同时带回了流式那一项（这个网关会回事件流）
      expect(body.stream).toBe(true);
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
