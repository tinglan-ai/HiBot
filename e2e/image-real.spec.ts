import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 真生图网关的端到端（默认跳过，一跑就花钱）。
 *
 * 与 e2e/image-gen.spec.ts 的分工：那条用假网关验**我们自己的链路**（审批 / blob / 渲染 /
 * 落盘），快且不花钱，进夜间门禁；这条只回答一个问题——**真的网关能不能被我们这样用**
 * （真 b64、真 PNG、真耗时、真尺寸）。所以它默认不跑，一次约一张图的钱。
 *
 *   HIBOT_IMAGE_BASE_URL  例如 https://api.inai.top/v1
 *   HIBOT_IMAGE_API_KEY   密钥（只在环境变量里）
 *   HIBOT_IMAGE_MODEL     例如 gpt-image-2.6-sunburst
 *
 * 实测（2026-11-25，1K 请求）：响应头 22.7s，body 3.05MB / 106.8s，PNG 2.29MB、**1254×1254**
 * ——请求的是 1024×1024，回来的不是它。所以这条用例把"真实尺寸"打出来，但**不断言等于请求值**：
 * 网关给多少就是多少，界面上的档位是"请求"，不是"保证"。
 */

const BASE_URL = (process.env.HIBOT_IMAGE_BASE_URL ?? "").trim();
const API_KEY = (process.env.HIBOT_IMAGE_API_KEY ?? "").trim();
const MODEL = (process.env.HIBOT_IMAGE_MODEL ?? "").trim();
const CONFIGURED = BASE_URL !== "" && API_KEY !== "" && MODEL !== "";

/** 真生图实测 1 分钟起步、慢网要 4 分钟；这里给 5 分钟。 */
const GEN_TIMEOUT = 300_000;

test.describe("真生图网关", () => {
  test.skip(!CONFIGURED, "没有 HIBOT_IMAGE_BASE_URL / HIBOT_IMAGE_API_KEY / HIBOT_IMAGE_MODEL，跳过真生图用例");
  test.setTimeout(GEN_TIMEOUT + 120_000);

  test("真网关出一张图：审批 → 生成 → 对话里解码 → 工作区落文件", async () => {
    const home = mkdtempSync(join(tmpdir(), "hibot-e2e-image-real-"));
    const workspace = join(home, "workspace");
    const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"]) delete env[key];

    const app = await electron.launch({
      args: electronArgs(home),
      env: {
        ...env,
        HIBOT_HEADLESS: "1",
        HIBOT_HOME: home,
        // 模型这一侧用脚本（不花对话的钱），只让 生图 这一步走真网关
        HIBOT_MOCK_SCRIPT: "tool_call:generate_image:{\"prompt\":\"一只橘猫坐在窗台上，水彩风格，米白背景\",\"size\":\"1k\"}",
      },
    });

    const startedAt = Date.now();
    try {
      const win = await app.firstWindow();
      await win.waitForLoadState("domcontentloaded");
      await expect(win.locator(".pill")).toHaveText(/已连接/iu, { timeout: 20_000 });
      const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
      const headers = { authorization: "Bearer " + bridge.token, "content-type": "application/json" };

      // 配真生图网关（走用户真会走的那条接口）
      const saved = await fetch(bridge.origin + "/v1/settings/image", {
        method: "PUT",
        headers,
        body: JSON.stringify({ baseURL: BASE_URL, model: MODEL, size: "1k", apiKey: API_KEY }),
      });
      expect(saved.status, "配生图网关失败：" + (await saved.text())).toBe(200);

      await win.locator("[data-testid=composer]").fill("帮我画一只橘猫");
      await win.locator("[data-testid=composer]").press("Enter");

      const card = win.locator("[data-testid=approval-card]");
      await expect(card).toBeVisible({ timeout: 30_000 });
      const cardText = (await card.innerText()).replace(/\s+/gu, " ").trim();
      console.log("[image-real] 审批卡：" + cardText.slice(0, 120));
      await card.locator("[data-testid=approval-once]").click();
      const approvedAt = Date.now();

      // 真生成：工具卡「运行中」可能要挂一分多钟
      const status = win.locator("[data-testid=tool-card]").first().locator(".tool__status");
      await expect(status).toHaveText("完成", { timeout: GEN_TIMEOUT });
      const genMs = Date.now() - approvedAt;

      const figure = win.locator("[data-testid=msg-attachment]").first();
      await expect(figure).toBeVisible({ timeout: 30_000 });
      const img = figure.locator("img");
      await img.scrollIntoViewIfNeeded();
      await expect
        .poll(async () => await img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 60_000 })
        .toBeGreaterThan(0);
      const natural = await img.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }));

      // 工作区里必须真的有这个文件（用户拿得走），并且是 PNG
      const generated = join(workspace, "generated");
      expect(existsSync(generated), "工作区里没有 generated/").toBe(true);
      const pngs = readdirSync(generated).filter((name) => name.endsWith(".png"));
      expect(pngs.length).toBe(1);
      const bytes = readFileSync(join(generated, pngs[0] as string));
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      const ihdr = { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) };

      console.log(
        "[image-real] 生成 " + Math.round(genMs / 1000) + "s，浏览器解码 " + natural.w + "×" + natural.h +
          "，文件 " + Math.round(bytes.length / 1024) + "KB IHDR " + ihdr.w + "×" + ihdr.h +
          "，总耗时 " + Math.round((Date.now() - startedAt) / 1000) + "s",
      );

      // 不断言"等于请求的 1024"：网关给多少就是多少（实测 1254）。但至少得是个像样的图。
      expect(natural.w).toBeGreaterThanOrEqual(512);
      expect(natural.w).toBe(ihdr.w);
      expect(bytes.length).toBeGreaterThan(50_000);
    } finally {
      await app.close();
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上刚退出时句柄可能没放完
      }
    }
  });
});