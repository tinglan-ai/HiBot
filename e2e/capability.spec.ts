import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 模型能力探测与降级（M3「可靠」）。
 *
 * 要证明的是几件用户能感觉到的事：
 * 1. 探测请求里**真的带了一个 tool**——否则"不支持工具"这个结论毫无意义；
 * 2. 网关说不支持时，Bot 设置里明确写出「不支持工具（只能纯对话）」，而不是让用户
 *    在第一次发消息时看到一句 "tools is not supported"；
 * 3. 降级不把对话弄哑：摘掉 tools 之后同一个网关仍然回得出话；
 * 4. 网关把流式悄悄降级（收下 stream:true 却回整块 JSON）时，徽标写「流式：不支持」，
 *    这一轮的请求真的改成非流式，回复照样到——而不是整轮对话失败。
 *
 * 用真网关而不是 HIBOT_MOCK_SCRIPT：降级发生在 model-runtime 的 resolve() 里，
 * 而注入的替身 provider 会绕过那一段——用 mock 就测不到这条路径。
 */

interface Seen {
  path: string;
  body: string;
}

/** 一条最小的事件流回包：正常网关在流式模式下就该这么说话 */
function sse(res: ServerResponse, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
  );
}

/** 只要请求里带 tools 就 400，不带就正常回一句话：这就是"不支持工具"的网关 */
function toolsRejectingChat({ body }: Seen, res: ServerResponse): void {
  if (body.includes('"tools"')) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ error: { message: "invalid request: tools is not supported", type: "invalid_request_error" } }),
    );
    return;
  }
  sse(res, "这个模型只会说话");
}

/**
 * 收得下 tools、也收得下 stream:true，但**从不说话事件流**：整块 JSON 是它唯一的形状。
 *
 * 这正是"网关把流式悄悄降级了"的现场——宿主照旧按流式发，边界上拿到的是一块 JSON，
 * 用户看到的是整轮对话失败，而完全看不出跟能力探测有什么关系。
 */
function streamDowngradingChat({ body }: Seen, res: ServerResponse): void {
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
      choices: [{ message: { content: maxTokens === 1 ? "pong" : "非流式也答得上来" }, finish_reason: "stop" }],
    }),
  );
}

/** 假网关：/models 一律回一个模型，chat/completions 交给 chatHandler（探测和真对话都打到这里） */
async function startGateway(
  chatHandler: (seen: Seen, res: ServerResponse) => void = toolsRejectingChat,
): Promise<{ baseURL: string; requests: Seen[]; close: () => Promise<void> }> {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const path = req.url ?? "";
      requests.push({ path, body });
      if (path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m-default" }] }));
        return;
      }
      chatHandler({ path, body }, res);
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

/** 启动应用、跳过启动向导、把一个网关配好；返回窗口和网关记录 */
async function launchWithGateway(gateway: { baseURL: string; requests: Seen[] }, home: string) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    // 不注入 HIBOT_MOCK_SCRIPT：这条用例要的就是"用户自己配的网关"那条真实路径
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
  await win.locator("[data-testid=onboarding-skip]").click();
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

  await win.locator("[data-testid=open-settings]").click();
  await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
  await win.locator("[data-testid=settings-provider-name]").fill("会挑食的网关");
  await win.locator("[data-testid=settings-baseurl]").fill(gateway.baseURL);
  await win.locator("[data-testid=settings-model]").fill("m-default");
  await win.locator("[data-testid=settings-apikey]").fill("{{SECRET_6kz7yplq}}");
  await win.locator("[data-testid=settings-save]").click();
  await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });
  await win.getByRole("button", { name: "关闭" }).click();

  /** 打开当前 Bot 的设置；能力徽章就在模型名那一格下面 */
  async function openBotForm(): Promise<void> {
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible();
  }

  return { app, win, openBotForm };
}

function lastChatBody(requests: Seen[]): {
  tools?: unknown[];
  max_tokens?: number;
  stream?: boolean;
  messages: Array<{ role: string; content: string }>;
} | null {
  const chat = requests.filter((r) => r.path.endsWith("/chat/completions"));
  const last = chat.at(-1);
  return last === undefined ? null : (JSON.parse(last.body) as never);
}

function firstChatBody(requests: Seen[]) {
  const chat = requests.filter((r) => r.path.endsWith("/chat/completions"));
  const first = chat[0];
  return first === undefined ? null : (JSON.parse(first.body) as {
    tools?: unknown[];
    max_tokens?: number;
    stream?: boolean;
    messages: Array<{ role: string; content: string }>;
  });
}

/** 探测按钮在模型名那一格下面；点它之前先说清"会花约 1 token" */
async function probeCapability(win: Page): Promise<void> {
  await expect(win.locator("[data-testid=model-capability]")).toHaveText("未检测");
  await expect(win.locator("[data-testid=model-capability-hint]")).toContainText("约 1 token");
  await win.locator("[data-testid=model-probe]").click();
}

test("探测说这个模型不支持工具：Bot 设置写明「不支持工具」，发消息照样有回复", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-capability-"));
  const gateway = await startGateway();
  try {
    const { app, win, openBotForm } = await launchWithGateway(gateway, home);

    await openBotForm();
    await probeCapability(win);
    // 结论落在徽章上：用户在这里就知道该换模型，而不是等发消息时吃一句英文 400
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("不支持工具（只能纯对话）", {
      timeout: 20_000,
    });
    await expect(win.locator("[data-testid=model-capability-hint]")).toContainText("不接受 tools");
    await win.locator("[data-testid=bot-cancel]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    /*
     * 关键一步：同一个网关，发一句话要有回复。
     * 宿主按探测结论摘掉了 tools——如果没摘，网关会 400，这里就只会看到一个错误气泡。
     */
    await win.locator("[data-testid=composer]").fill("你能干什么");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("这个模型只会说话", {
      timeout: 20_000,
    });
    // 降级还体现在出网的请求形状上：这一轮没有 tools
    expect(lastChatBody(gateway.requests)?.tools).toBeUndefined();

    await app.close();
  } finally {
    await gateway.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});

test("探测说网关把流式降级了：徽标写「流式：不支持」，发消息仍然收得到回复", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-capability-stream-"));
  const gateway = await startGateway(streamDowngradingChat);
  try {
    const { app, win, openBotForm } = await launchWithGateway(gateway, home);

    await openBotForm();
    await probeCapability(win);
    /*
     * 两项结论相反正是这条用例要的：网关收得下 tools（支持），却把流式降级了（不支持）。
     * 合成一句"部分支持"会让用户不知道该换模型还是该换网关。
     */
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("支持工具", { timeout: 20_000 });
    await expect(win.locator("[data-testid=model-capability-stream]")).toHaveText("流式：不支持");
    await expect(win.locator("[data-testid=model-capability-hint]")).toContainText("整块 JSON");
    await win.locator("[data-testid=bot-cancel]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    /*
     * 关键一步：同一个网关，发一句话要有回复。
     * 宿主按探测结论把这一轮的请求改成非流式，再拿整块回包摊成一个 delta——
     * 没有这段降级，这里只会看到一个错误气泡。
     */
    await win.locator("[data-testid=composer]").fill("你能干什么");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("非流式也答得上来", {
      timeout: 20_000,
    });
    // 降级也体现在出网请求的形状上：这一轮没有 stream:true
    expect(lastChatBody(gateway.requests)?.stream).toBe(false);

    await app.close();
  } finally {
    await gateway.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});

test("探测请求体里真的带了一个 tool，且只花 1 个 token", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-capability-probe-"));
  const gateway = await startGateway();
  try {
    const { app, win, openBotForm } = await launchWithGateway(gateway, home);

    await openBotForm();
    await probeCapability(win);
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("不支持工具（只能纯对话）", {
      timeout: 20_000,
    });

    const probe = firstChatBody(gateway.requests);
    // 没有这一个 tool，"支不支持 tools"这个问题就等于没问
    expect(probe?.tools).toHaveLength(1);
    expect(probe?.max_tokens).toBe(1);
    expect(probe?.stream).toBe(false);
    expect(probe?.messages).toEqual([{ role: "user", content: "ping" }]);

    await app.close();
  } finally {
    await gateway.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
