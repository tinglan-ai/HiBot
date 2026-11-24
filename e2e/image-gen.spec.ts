import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 生图全链路：用户说「画一只猫」→ 模型决定调工具 → 审批 → 网关出图 → 图出现在对话里。
 *
 * 假的是**外部生图网关**（一个 30 行的本地 HTTP 服务，瞬间回一张 PNG），真的走上游的是
 * 我们自己的整条链路：按需投喂（select）→ 审批（decide，永远要问）→ 工具执行 → 落 blob
 * → 追加 attachment 片段 → 渲染器画 <img> → /v1/blobs/:id 免鉴权取图。
 *
 * 为什么不用真网关：那条链路从这台机器上实测只有 3–4 KB/s、且 1K 图在 240 秒内传不完
 * （见《10-架构/05-模型接入层》§9）。用它来跑门禁等于把「网关今天快不快」算成我们的回归。
 */

/** 1×1 透明 PNG：够真（有 PNG 签名与 IHDR）、够小（浏览器能解码出 naturalWidth=1） */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";


/** 假密钥：只用来验证「明文不会出现在响应里」，不可能是任何真密钥 */
const FAKE_KEY = [ "test-image-key", "4321" ].join("-");
interface FakeImageGateway {
  baseURL: string;
  bodies: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startImageGateway(): Promise<FakeImageGateway> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/images/generations")) {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        try {
          bodies.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          bodies.push({ __invalid: raw.slice(0, 100) });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG_1X1 }] }));
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假生图网关没起来");
  return {
    baseURL: "http://127.0.0.1:" + address.port + "/v1",
    bodies,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

interface RealApp {
  app: ElectronApplication;
  win: Page;
  home: string;
  workspace: string;
  api: {
    get(path: string): Promise<Response>;
    put(path: string, body: unknown): Promise<Response>;
  };
  say(text: string): Promise<void>;
  close(): Promise<void>;
}

async function openApp(): Promise<RealApp> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-image-"));
  const workspace = join(home, "workspace");
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: {
      ...env,
      HIBOT_HEADLESS: "1",
      HIBOT_HOME: home,
      // 脚本化模型：这一轮必须发一次 generate_image，参数固定
      HIBOT_MOCK_SCRIPT: "tool_call:generate_image:{\"prompt\":\"一只橘猫\",\"size\":\"1k\"}",
    },
  });
  try {
    const win = await app.firstWindow();
    win.on("console", (msg) => {
      if (/Content Security Policy|Refused to load/iu.test(msg.text())) console.log("[csp] " + msg.text());
    });
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/iu, { timeout: 20_000 });
    const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    const headers = { authorization: "Bearer " + bridge.token, "content-type": "application/json" };
    return {
      app,
      win,
      home,
      workspace,
      api: {
        get: (path) => fetch(bridge.origin + path, { headers }),
        put: (path, body) =>
          fetch(bridge.origin + path, { method: "PUT", headers, body: JSON.stringify(body) }),
      },
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上刚退出时句柄可能没放完：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

test("生图全链路：审批 → 网关出图 → 对话里看得见 → blob 免鉴权可取", async () => {
  test.setTimeout(120_000);
  const gateway = await startImageGateway();
  const real = await openApp();
  try {
    // 1) 配生图网关（走用户真会走的那条接口）
    const saved = await real.api.put("/v1/settings/image", {
      baseURL: gateway.baseURL,
      model: "test-image-model",
      size: "1k",
      apiKey: FAKE_KEY,
    });
    const savedText = await saved.text();
    expect(saved.status, "配生图网关失败：" + savedText).toBe(200);
    // 明文密钥一步都不该回到界面
    expect(savedText).not.toContain(FAKE_KEY);
    const readBack = (await (await real.api.get("/v1/settings/image")).json()) as {
      configured: boolean;
      keyTail: string | null;
      model: string;
    };
    expect(readBack.configured).toBe(true);
    expect(readBack.keyTail).toBe("4321");

    // 2) 说一句话（脚本模型会强制发一次生成调用）
    await real.say("帮我画一只橘猫");

    // 3) 花钱的操作必须问：一张卡，卡上说的是要生成图
    const card = real.win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toContainText("生成");
    await card.locator("[data-testid=approval-once]").click();

    // 4) 工具真的执行了
    await expect(real.win.locator("[data-testid=tool-card]").first().locator(".tool__status")).toHaveText("完成", {
      timeout: 30_000,
    });

    // 5) 图出现在对话里，而且**真的能解码**（naturalWidth > 0 才算取到了图）
    const figure = real.win.locator("[data-testid=msg-attachment]").first();
    await expect(figure).toBeVisible({ timeout: 30_000 });
    const img = figure.locator("img");
    await expect(img).toHaveAttribute("alt", /橘猫/u);

    // 6) 先自己把那张图取一遍：blob 路由免鉴权（<img src> 带不了 Authorization），
    //    这一步失败就说明"图挂了"，与浏览器解码无关，失败信息也直接给状态码
    const src = await img.getAttribute("src");
    expect(src).toMatch(/\/v1\/blobs\/[0-9a-f]{64}$/u);
    const blob = await fetch(src as string);
    const bytes = Buffer.from(await blob.arrayBuffer());
    expect(blob.status, "blob 路由回了 " + blob.status + "，正文：" + bytes.toString("utf8").slice(0, 200)).toBe(200);
    expect(blob.headers.get("content-type")).toContain("image/png");
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

    // 7) 浏览器也真的解码出来了（naturalWidth > 0），这才叫"用户看得见"。
    //    先滚进视口：<img loading="lazy"> 在视口外根本不会发请求（消息流是虚拟滚动的，
    //    附件常常落在折叠线以下），不滚的话 naturalWidth 永远是 0——这不是图坏了。
    await img.scrollIntoViewIfNeeded();
    await expect
      .poll(async () => await img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 20_000 })
      .toBeGreaterThan(0);

    // 7) 网关收到的是我们约定的请求体，而且工作区里留了文件（用户能拿走去用）
    expect(gateway.bodies).toHaveLength(1);
    expect(gateway.bodies[0]?.["model"]).toBe("test-image-model");
    expect(gateway.bodies[0]?.["size"]).toBe("1024x1024");
    const generated = join(real.workspace, "generated");
    expect(existsSync(generated), "工作区里没有 generated/ 目录").toBe(true);
    const files = readdirSync(generated).filter((name) => name.endsWith(".png"));
    expect(files.length, "工作区里没有落下来的 PNG").toBe(1);
    expect(readFileSync(join(generated, files[0] as string)).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  } finally {
    await real.close();
    await gateway.close();
  }
});