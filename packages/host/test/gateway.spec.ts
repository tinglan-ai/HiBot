import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { auth, createSession, makeHost, waitForEvent } from "./helpers.js";

/**
 * 假网关：一个真的 HTTP 服务，说 OpenAI 协议。
 *
 * 为什么不用 mock provider：mock 完全绕过了线上格式。工具循环第二轮最容易错的三件事
 * （assistant 的 tool_calls 要原样回传、tool 消息要带 tool_call_id、增量的 arguments 要拼装）
 * 只有走真实 HTTP 才验证得到。
 */
interface GatewayRequest {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

interface GatewayOptions {
  /** 模拟密钥失效：chat 请求直接 401 */
  unauthorized?: boolean;
}

async function startGateway(respond: (req: GatewayRequest, index: number) => string, options: GatewayOptions = {}) {
  const requests: GatewayRequest[] = [];
  let index = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const recorded: GatewayRequest = {
        path: req.url ?? "",
        authorization: req.headers.authorization,
        body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>),
      };
      requests.push(recorded);

      if (recorded.path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }

      if (options.unauthorized) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }

      const payload = respond(recorded, index);
      index += 1;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(payload);
    });
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  const baseURL = `http://127.0.0.1:${address.port}/v1`;

  return {
    baseURL,
    requests,
    close: (): Promise<void> => new Promise((done) => server.close(() => done())),
  };
}

/** 一轮纯文本回复 */
const textReply = (text: string): string =>
  frame({ choices: [{ delta: { reasoning_content: "想一下" } }] }) +
  frame({ choices: [{ delta: { content: text } }] }) +
  frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3 } }) +
  "data: [DONE]\n\n";

/** 一轮工具调用（参数故意拆成两片，验证增量拼装） */
const toolCallReply = (): string =>
  frame({
    choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: '{"path":' } }] } }],
  }) +
  frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"notes.txt"}' } }] } }] }) +
  frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }) +
  "data: [DONE]\n\n";

function setup(gateway: { baseURL: string }) {
  const dataDir = mkdtempSync(join(tmpdir(), "hibot-gw-"));
  const secrets = createSecretStore({ dataDir, box: createMemorySecretBox() });
  const model = createModelRuntime({ dataDir, secrets });
  model.save({ baseURL: gateway.baseURL, model: "test-model", apiKey: "sk-gateway-test" });
  return { dataDir, model };
}

describe("真实网关链路", () => {
  it("走 HTTP + SSE 拿到流式文本，请求头带上了密钥和模型名", async () => {
    const gateway = await startGateway(() => textReply("你好，我是真网关"));
    try {
      const { dataDir, model } = setup(gateway);
      const { app, bus, db } = makeHost({ provider: null, modelRuntime: model, dataDir });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });

      const sessionId = await createSession(app);
      const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "你好", clientMessageId: "g-1" }),
      });
      expect(res.status).toBe(200);
      expect(events.join("")).toContain("你好，我是真网关");
      expect(events.join("")).toContain('"kind":"reasoning"');

      const sent = gateway.requests[0];
      expect(sent?.authorization).toBe("Bearer sk-gateway-test");
      expect(sent?.body["model"]).toBe("test-model");
      expect(sent?.body["stream"]).toBe(true);
      db.close();
    } finally {
      await gateway.close();
    }
  });

  it("工具循环在真实协议上成立：结果回灌后第二轮拿到 tool_call_id 与 assistant.tool_calls", async () => {
    const gateway = await startGateway((_req, index) => (index === 0 ? toolCallReply() : textReply("文件里写着 hello")));
    try {
      const { dataDir, model } = setup(gateway);
      const { app, bus, db, workspaceRoot } = makeHost({ provider: null, modelRuntime: model, dataDir });
      mkdirSync(workspaceRoot, { recursive: true });
      writeFileSync(join(workspaceRoot, "notes.txt"), "hello\n", "utf8");

      const sessionId = await createSession(app);
      const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "读一下 notes.txt", clientMessageId: "g-2" }),
      });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });
      await waitForEvent(events, (s) => s.includes("你好") || s.includes("hello"), 5000).catch(() => {});
      await pending;

      expect(gateway.requests).toHaveLength(2);
      const second = gateway.requests[1]?.body["messages"] as Array<Record<string, unknown>>;

      // 1) assistant 的 tool_calls 必须原样回传，否则模型不知道上一轮干了什么
      const assistant = second.find((m) => m["role"] === "assistant" && m["tool_calls"]);
      expect(assistant).toBeTruthy();
      const toolCalls = assistant?.["tool_calls"] as Array<Record<string, unknown>>;
      expect(toolCalls[0]?.["id"]).toBe("call_1");

      // 2) tool 结果必须带 tool_call_id，否则网关对不上
      const toolMessage = second.find((m) => m["role"] === "tool");
      expect(toolMessage?.["tool_call_id"]).toBe("call_1");
      expect(String(toolMessage?.["content"])).toContain("hello");
      db.close();
    } finally {
      await gateway.close();
    }
  });

  it("网关 401 时给一条可读错误，回合不崩", async () => {
    const gateway = await startGateway(() => "", { unauthorized: true });
    try {
      const { dataDir, model } = setup(gateway);
      const { app, bus, db } = makeHost({ provider: null, modelRuntime: model, dataDir });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });

      const sessionId = await createSession(app);
      const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "hi", clientMessageId: "g-3" }),
      });
      // 回合正常结束（HTTP 200），错误以事件形式告知界面
      expect(res.status).toBe(200);
      expect(events.join("")).toContain("event: error");
      db.close();
    } finally {
      await gateway.close();
    }
  });
});
