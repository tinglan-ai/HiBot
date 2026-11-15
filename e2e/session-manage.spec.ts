import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/** Windows 上退出后文件句柄可能残留：收尾失败不该把已通过的用例判红 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 交给系统清理 */
  }
}

/**
 * 对话管理的真机验收。
 *
 * 多会话有了之后，用户必然会问三件事：这个标题能不能改、不要的能不能删、
 * 记得的一句话能不能找到。这三件都要在这里有证据。
 */
async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-sessmgr-"))) {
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
        await expect(win.locator("[data-testid=bot-text]").first()).toContainText(text, {
          timeout: 20_000,
        });
      },
      async openSessions(): Promise<void> {
        await win.locator("[data-testid=open-sessions]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      },
      async newSession(): Promise<void> {
        await win.locator("[data-testid=session-new]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0, { timeout: 10_000 });
        await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 10_000 });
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

test("重命名会话：标题立刻生效，重启后还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-sessmgr-rename-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await session.say("第一个话题");

      await session.openSessions();
      await win.locator("[data-testid=session-rename]").first().click();
      const input = win.locator("[data-testid=session-title-input]");
      await expect(input).toBeVisible();
      await input.fill("周报讨论");
      await input.press("Enter");

      await expect(win.locator("[data-testid=sessions-panel]")).toContainText("周报讨论", {
        timeout: 10_000,
      });
      // 顶栏那颗「对话」按钮的标题也要跟着变：它显示的就是当前会话
      await expect(win.locator("[data-testid=open-sessions]")).toContainText("周报讨论", {
        timeout: 10_000,
      });
      await session.closeKeepHome();
    }

    {
      const session = await openApp(home);
      const { win } = session;
      await session.openSessions();
      await expect(win.locator("[data-testid=sessions-panel]")).toContainText("周报讨论", {
        timeout: 20_000,
      });
      await session.closeKeepHome();
    }
  } finally {
    cleanup(home);
  }
});

test("删除当前对话：确认后列表少一个，自动切到剩下的那个", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-sessmgr-delete-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await session.say("要保留的话题");
      await session.openSessions();
      await session.newSession();
      await session.say("要删掉的话题");

      await session.openSessions();
      // 当前会话排在最前面（updatedAt 倒序）
      const current = win.locator("[data-testid=session-item]").filter({ has: win.locator("[data-testid=session-current]") });
      await current.locator("[data-testid=session-delete]").click();
      await expect(win.locator("[data-testid=session-delete-confirm]")).toBeVisible();
      await win.locator("[data-testid=session-delete-ok]").click();

      // 列表只剩一个，且顶栏切到了它
      await expect(win.locator("[data-testid=session-item]")).toHaveCount(1, { timeout: 10_000 });
      await expect(win.locator("[data-testid=open-sessions]")).toContainText("要保留的话题", {
        timeout: 10_000,
      });
      await session.closeKeepHome();
    }

    {
      const session = await openApp(home);
      const { win } = session;
      await session.openSessions();
      await expect(win.locator("[data-testid=session-item]")).toHaveCount(1, { timeout: 20_000 });
      await expect(win.locator("[data-testid=sessions-panel]")).toContainText("要保留的话题");
      await session.closeKeepHome();
    }
  } finally {
    cleanup(home);
  }
});

test("搜索消息：找得到另一个对话里说过的话，点一下跳过去", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.say("苹果的预算按季度走");
    await session.openSessions();
    await session.newSession();
    await session.say("香蕉的排期下周定");

    await session.openSessions();
    await win.locator("[data-testid=session-search]").fill("香蕉");
    // 用户那句与助手的回声都含"香蕉"，命中可能不止一条——都指向同一个对话
    const hit = win.locator("[data-testid=search-hit]");
    await expect(hit.first()).toBeVisible({ timeout: 10_000 });
    await expect(hit.first()).toContainText("香蕉");

    await hit.first().click();
    await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("香蕉的排期下周定", {
      timeout: 10_000,
    });
  } finally {
    await session.close();
  }
});

test("导出入口在面板里（不点：会弹系统保存框）", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.say("要导出的一句话");
    await session.openSessions();
    await expect(win.locator("[data-testid=session-export]").first()).toBeVisible();
  } finally {
    await session.close();
  }
});
