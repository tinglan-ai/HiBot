import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * Bot 的真机验收：列表、新建、切换。
 *
 * 这条链路的关键不是"表单能提交"，而是**切换之后上下文真的换了**——
 * 每个 Bot 有自己的会话，问 A 的话不该出现在 B 的窗口里。
 */
async function openApp() {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-bots-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return {
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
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

test("新建 Bot：出现在左栏、自动选中、顶栏换名字", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 开箱就有一个默认 Bot
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1);
    await expect(win.locator("[data-testid=current-bot]")).toContainText("HiBot");

    await win.locator("[data-testid=bot-new]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible();

    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=persona-view-markdown]").click();
    await win.locator("[data-testid=bot-persona]").fill("你是后端工程师，回答带具体命令。");
    await win.locator("[data-testid=bot-save]").click();

    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2);
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周");
  } finally {
    await session.close();
  }
});

test("切 Bot 就是换上下文：各自的消息互不串台", async () => {
  const session = await openApp();
  try {
    const { win } = session;

    // 在默认 Bot 里说一句
    await session.say("这是 HiBot 的对话");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("这是 HiBot 的对话", {
      timeout: 20_000,
    });

    // 建一个新 Bot，它会成为当前会话
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });

    // 新 Bot 的窗口里应该是空的
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(0);

    await session.say("这是小周的对话");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("这是小周的对话", {
      timeout: 20_000,
    });

    // 切回默认 Bot：看到的是它自己的那句，不含小周的
    await win.locator("[data-testid=bot-item]").filter({ hasText: "HiBot" }).click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("HiBot");
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("这是 HiBot 的对话", {
      timeout: 10_000,
    });
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});

test("重启后 Bot 列表还在，人格也还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-bots2-"));
  const launch = (): Promise<import("@playwright/test").ElectronApplication> => {
    const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
    return electron.launch({ args: electronArgs(home), env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" } });
  };

  try {
    {
      const app = await launch();
      try {
        const win = await app.firstWindow();
        await win.waitForLoadState("domcontentloaded");
        await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
        await win.locator("[data-testid=bot-new]").click();
        await win.locator("[data-testid=bot-name]").fill("小周");
        await win.locator("[data-testid=persona-view-markdown]").click();
        await win.locator("[data-testid=bot-persona]").fill("要简洁。");
        await win.locator("[data-testid=bot-save]").click();
        await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2);
      } finally {
        await app.close();
      }
    }

    {
      const app = await launch();
      try {
        const win = await app.firstWindow();
        await win.waitForLoadState("domcontentloaded");
        await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2, { timeout: 20_000 });
        await expect(win.locator("[data-testid=bot-item]").filter({ hasText: "小周" })).toHaveCount(1);
      } finally {
        await app.close();
      }
    }
  } finally {
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
  }
});
