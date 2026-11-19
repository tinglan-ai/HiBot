import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * 假网关：说 OpenAI 协议的真 HTTP 服务。
 *
 * 这条 E2E 要证明的不是"设置面板能点"，而是**用户配了网关之后，应用真的在跟网关说话**：
 * 密钥经 safeStorage 加密落盘、重启后还能解出来、对话走的是 /chat/completions 而不是 mock。
 */
async function startGateway(reply: string) {
  let chatCalls = 0;
  let lastAuth: string | undefined;

  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }

    chatCalls += 1;
    lastAuth = req.headers.authorization;
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n",
    );
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    get chatCalls() {
      return chatCalls;
    },
    get lastAuth() {
      return lastAuth;
    },
    close: (): Promise<void> => new Promise((done) => server.close(() => done())),
  };
}

async function launch(home: string): Promise<ElectronApplication> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 故意不设 HIBOT_MOCK_SCRIPT：这条用例要的就是"用户自己配的模型"这条真实路径
  return electron.launch({ args: electronArgs(home), env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home } });
}

async function bridge(app: ElectronApplication): Promise<{ origin: string; token: string }> {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
}

function api(base: { origin: string; token: string }) {
  const headers = { authorization: `Bearer ${base.token}`, "content-type": "application/json" };
  return {
    get: (path: string) => fetch(`${base.origin}${path}`, { headers }),
    put: (path: string, body: unknown) =>
      fetch(`${base.origin}${path}`, { method: "PUT", headers, body: JSON.stringify(body) }),
  };
}

test("配好网关后，对话真的走网关（不再是 mock 回显）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-gw-"));
  const gateway = await startGateway("这是网关返回的话");
  const app = await launch(home);

  try {
    const base = await bridge(app);
    const saved = await api(base).put("/v1/settings/model", {
      baseURL: gateway.baseURL,
      model: "test-model",
      apiKey: "sk-e2e-0000-1111",
    });
    expect(saved.status).toBe(200);
    // 响应里绝不能出现明文密钥
    expect(await saved.clone().text()).not.toContain("sk-e2e-0000-1111");

    const readBack = await api(base).get("/v1/settings/model");
    const settings = (await readBack.json()) as { configured: boolean; keyTail: string | null };
    expect(settings.configured).toBe(true);
    expect(settings.keyTail).toBe("1111");

    const probe = await fetch(`${base.origin}/v1/settings/model/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" },
    });
    expect(((await probe.json()) as { ok: boolean }).ok).toBe(true);

    const win = app.windows()[0] ?? (await app.firstWindow());
    await win.locator("[data-testid=composer]").fill("说句话");
    await win.locator("[data-testid=composer]").press("Enter");

    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("这是网关返回的话", {
      timeout: 20_000,
    });

    expect(gateway.chatCalls).toBe(1);
    expect(gateway.lastAuth).toBe("Bearer sk-e2e-0000-1111");
  } finally {
    await app.close();
    await gateway.close();
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
  }
});

test("重启后密钥还能解出来（safeStorage 真的加密落盘了，不是内存里凑合）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-gw2-"));
  const first = await startGateway("第一次的回复");
  const second = await startGateway("重启后的回复");

  try {
    // 第一轮：在应用里配好并说一句
    {
      const app = await launch(home);
      try {
        const base = await bridge(app);
        await api(base).put("/v1/settings/model", {
          baseURL: first.baseURL,
          model: "test-model",
          apiKey: "sk-persist-abcd",
        });
        const win = app.windows()[0] ?? (await app.firstWindow());
        await win.locator("[data-testid=composer]").fill("一");
        await win.locator("[data-testid=composer]").press("Enter");
        await expect(win.locator("[data-testid=bot-text]").first()).toContainText("第一次的回复", {
          timeout: 20_000,
        });
      } finally {
        await app.close();
      }
    }

    // 第二轮：同一个数据目录重新启动，配置和密钥应当还在
    {
      const app = await launch(home);
      try {
        const base = await bridge(app);
        const settings = (await (await api(base).get("/v1/settings/model")).json()) as {
          configured: boolean;
          keyTail: string | null;
        };
        expect(settings.configured, "重启后配置应当还在").toBe(true);
        expect(settings.keyTail).toBe("abcd");

        // 但网关地址变了（端口每次不同）——只改地址不传 key，验证"密钥被保留"
        await api(base).put("/v1/settings/model", { baseURL: second.baseURL, model: "test-model" });

        const win = app.windows()[0] ?? (await app.firstWindow());
        await win.locator("[data-testid=composer]").fill("二");
        await win.locator("[data-testid=composer]").press("Enter");
        await expect(win.locator("[data-testid=bot-text]").last()).toContainText("重启后的回复", {
          timeout: 20_000,
        });
        expect(second.lastAuth).toBe("Bearer sk-persist-abcd");
      } finally {
        await app.close();
      }
    }
  } finally {
    await first.close();
    await second.close();
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
  }
});
