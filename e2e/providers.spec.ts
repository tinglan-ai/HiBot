import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 假网关：一个说 OpenAI 协议的真 HTTP 服务，回固定的一句话。
 *
 * 两个网关回答不同内容，是"每个 Bot 真的用自己的网关"的唯一证据——
 * 如果宿主还是一条全局网关，两只 Bot 会说出同一句话。
 */
async function startGateway(reply: string) {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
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
    close: (): Promise<void> => new Promise((done) => server.close(() => done())),
  };
}

/**
 * 多网关的真机验收。
 *
 * 要证明的不是"设置页能填两个表单"，而是：**群里的两只 Bot 各自走自己那条网关**，
 * 密钥各自加密落盘，且界面从头到尾只显示尾号。
 */
test("配两个网关，Bot 各用各的；新增/测试/挑网关都在界面里完成", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-providers-"));
  const gatewayA = await startGateway("A 网关的回话");
  const gatewayB = await startGateway("B 网关的回话");
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // userData 也放进临时目录：共用默认目录时，另一个正在跑的 HiBot 会占着单实例锁，E2E 会静默退出
  const app = await electron.launch({
    args: [appRoot, `--user-data-dir=${join(home, "user-data")}`],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });

    /*
     * 本用例要验的是「在设置面板里配多个网关」这条路径，而首次启动且没配模型时
     * 启动向导（HIB-053）会盖在主界面之上。这里像真实用户一样点「跳过」——
     * 顺带也验了"跳过之后设置照常可用"，不是把它藏起来。
     * 不注入 HIBOT_MOCK_SCRIPT：这条用例要的就是"用户自己配的网关"这条真实路径。
     */
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    // 第一个网关：全部在设置面板里点出来
    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("A 网关");
    await win.locator("[data-testid=settings-baseurl]").fill(gatewayA.baseURL);
    await win.locator("[data-testid=settings-model]").fill("m-a");
    await win.locator("[data-testid=settings-apikey]").fill("sk-a-key-1111");
    await win.locator("[data-testid=settings-save]").click();

    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });
    await expect(win.locator("[data-testid=settings-provider]").first()).toContainText("A 网关");
    await expect(win.locator("[data-testid=settings-provider]").first()).toContainText("默认");
    // 界面上只有尾号，明文密钥一步都不出宿主进程
    await expect(win.locator("[data-testid=settings-provider]").first()).toContainText("1111");
    await expect(win.locator("[data-testid=settings-panel]")).not.toContainText("sk-a-key-1111");

    // 模型清单：宿主代拉网关的 /models，点一下按钮就能拿到（datalist 本身不展开断言，状态行足够）
    await win.locator("[data-testid=settings-model-fetch]").click();
    await expect(win.locator("[data-testid=settings-model-meta]")).toContainText("刚刚获取 · 1 个模型", {
      timeout: 15_000,
    });

    // 测试连接：宿主代发，界面只拿结论
    await win.locator("[data-testid=settings-test]").click();
    await expect(win.locator("[data-testid=settings-status]")).toContainText("连上了", { timeout: 15_000 });
    // HIB-124：延迟与结论一起显示，用户能分清"网关慢"和"网关不通"
    await expect(win.locator("[data-testid=settings-status]")).toContainText(/延迟 \d+ ms/);

    // 第二个网关
    await win.locator("[data-testid=settings-provider-add]").click();
    await win.locator("[data-testid=settings-provider-name]").fill("B 网关");
    await win.locator("[data-testid=settings-baseurl]").fill(gatewayB.baseURL);
    await win.locator("[data-testid=settings-model]").fill("m-b");
    await win.locator("[data-testid=settings-apikey]").fill("sk-b-key-2222");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(2, { timeout: 10_000 });

    // 关掉设置，建一只用 B 网关的 Bot
    await win.getByRole("button", { name: "关闭" }).click();
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });

    // 在 Bot 设置里给它挑 B 网关
    await win.locator("[data-testid=current-bot]").click();
    await expect(win.locator("[data-testid=bot-provider]")).toBeVisible({ timeout: 10_000 });
    await win.locator("[data-testid=bot-provider]").selectOption({ label: "B 网关（m-b）" });
    // Bot 设置的模型覆盖输入复用同一份清单：选网关后就能拉 B 网关的模型
    await win.locator("[data-testid=bot-model-fetch]").click();
    await expect(win.locator("[data-testid=bot-model-meta]")).toContainText("1 个模型", { timeout: 15_000 });
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

    // 小周说一句：走 B 网关
    await win.locator("[data-testid=composer]").fill("报个到");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("B 网关的回话", {
      timeout: 20_000,
    });

    // 切回 HiBot：同一个应用、同一份配置，走的是默认的 A 网关
    await win.locator("[data-testid=bot-item]").filter({ hasText: "HiBot" }).click();
    await win.locator("[data-testid=composer]").fill("你也报个到");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("A 网关的回话", {
      timeout: 20_000,
    });
  } finally {
    await app.close();
    await gatewayA.close();
    await gatewayB.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
