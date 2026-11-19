import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/** 第一次请求失败的 mock：制造"宿主收下了用户消息、但回复失败"的真实路径 */
const FAIL_ONCE_SCRIPT = "fail_once:echo";

async function openApp() {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-retry-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 每个用例独立 userData：默认 userData 是全局共享的，多个 worktree/测试同时跑
    // 会抢同一个单实例锁，第二个 Electron 会直接退出（看起来像启动崩溃）
    args: [appRoot, `--user-data-dir=${join(home, "electron-profile")}`],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: FAIL_ONCE_SCRIPT },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      win,
      async close(): Promise<void> {
        await app.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
    throw error;
  }
}

test("回复失败时错误条给「重新生成」，点了真的重跑并保留原消息", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("这句第一次会失败");
    await win.locator("[data-testid=composer]").press("Enter");

    // 用户消息已经落库并显示，说明失败发生在"宿主已收到、回复没成功"之后
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1, { timeout: 20_000 });

    const bar = win.locator("[data-testid=error-bar]");
    await expect(bar).toBeVisible({ timeout: 20_000 });
    await expect(bar).toContainText("模拟网关错误");
    // 宿主已经收下消息 → 按钮必须是「重新生成」，不是「重试」
    const retryButton = bar.locator("[data-testid=error-retry]");
    await expect(retryButton).toHaveText("重新生成");

    await retryButton.click();

    // 重跑成功：回复出现、错误条消失、用户消息仍然只有一条（没被重新插入）
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("这句第一次会失败", {
      timeout: 20_000,
    });
    await expect(bar).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});

test("错误条可以关掉，已产出的内容不会被清掉", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("失败也要留着这句话");
    await win.locator("[data-testid=composer]").press("Enter");
    const bar = win.locator("[data-testid=error-bar]");
    await expect(bar).toBeVisible({ timeout: 20_000 });

    await bar.locator("[data-testid=error-close]").click();
    await expect(bar).toHaveCount(0);
    await expect(win.locator("[data-testid=user-text]")).toHaveText("失败也要留着这句话");
  } finally {
    await session.close();
  }
});
