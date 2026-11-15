import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 删临时数据目录。
 *
 * Windows 上 Electron 退出后，杀毒/索引服务可能还占着刚写过的 SQLite 与日志文件，
 * rmSync 会 EPERM。这跟用例断言无关——把临时目录留给系统清理，
 * 不要因为收尾失败把一条已经通过的用例判红。
 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 交给系统清理 */
  }
}
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 一个 Bot 多个对话的真机验收。
 *
 * 以前每个 Bot 只有一个会话：想开新话题就只能换 Bot，旧话题也找不回来。
 * 这条链路要证明：能新建对话、能在两个对话之间来回切、重启后两个都还在。
 */
async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-sessions-"))) {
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
      async openSessions(): Promise<void> {
        await win.locator("[data-testid=open-sessions]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      },
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
      },
      async closeKeepHome(): Promise<void> {
        await app.close();
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    cleanup(home);
    throw error;
  }
}

test("能开新对话、切回旧对话，内容互不串台", async () => {
  const session = await openApp();
  try {
    const { win } = session;

    await session.say("第一个话题");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("第一个话题", {
      timeout: 20_000,
    });

    // 新建对话：窗口应该是空的
    await session.openSessions();
    await win.locator("[data-testid=session-new]").click();
    await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0, { timeout: 10_000 });
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(0);

    await session.say("第二个话题");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("第二个话题", {
      timeout: 20_000,
    });

    // 面板里两个对话，标题来自首条消息（自动起标题）
    await session.openSessions();
    const items = win.locator("[data-testid=session-item]");
    await expect(items).toHaveCount(2, { timeout: 10_000 });
    await expect(win.locator("[data-testid=sessions-panel]")).toContainText("第一个话题");
    await expect(win.locator("[data-testid=sessions-panel]")).toContainText("第二个话题");

    // 切回第一个：看到的是它自己的那句话
    await items.filter({ hasText: "第一个话题" }).click();
    await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("第一个话题", {
      timeout: 10_000,
    });
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});

test("重启后两个对话都还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-sessions-restart-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await session.say("第一个话题");
      await expect(win.locator("[data-testid=bot-text]").first()).toContainText("第一个话题", {
        timeout: 20_000,
      });
      await session.openSessions();
      await win.locator("[data-testid=session-new]").click();
      await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0, { timeout: 10_000 });
      await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 10_000 });
      await session.say("第二个话题");
      await expect(win.locator("[data-testid=bot-text]").first()).toContainText("第二个话题", {
        timeout: 20_000,
      });
      await session.closeKeepHome();
    }

    {
      const session = await openApp(home);
      const { win } = session;
      await session.openSessions();
      await expect(win.locator("[data-testid=session-item]")).toHaveCount(2, { timeout: 20_000 });
      await session.closeKeepHome();
    }
  } finally {
    cleanup(home);
  }
});
