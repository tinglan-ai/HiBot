import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * Bot 归档的真机验收。
 *
 * 之前"能建不能删"：建错一个 Bot，它永远占着左栏。这里要证明的不只是
 * "按钮能点"，而是三件事：
 * 1. 归档后它真的从列表消失，当前会话自动切走；
 * 2. 它没有消失到找不回来——已归档里能恢复；
 * 3. 归档没有抹掉聊天记录，恢复后那句还在。
 */
async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-archive-"))) {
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
      home,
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
      async closeKeepHome(): Promise<void> {
        await app.close();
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

test("归档后从列表消失，已归档里能恢复，聊天记录还在", async () => {
  const session = await openApp();
  try {
    const { win } = session;

    // 建一个小周，说一句——这句是待会儿验证"记录没被归档抹掉"的证据
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await session.say("小周的暗号");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("小周的暗号", {
      timeout: 20_000,
    });

    // 归档：确认层必须出现，说明会发生什么
    const row = win.locator("[data-testid=bot-row]").filter({ hasText: "小周" });
    await row.locator("[data-testid=bot-archive]").click();
    await expect(win.locator("[data-testid=archive-confirm]")).toBeVisible();
    await expect(win.locator("[data-testid=archive-confirm]")).toContainText("恢复");
    await win.locator("[data-testid=archive-confirm-ok]").click();

    // 从列表消失，当前 Bot 自动切回还在的那个
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1, { timeout: 10_000 });
    await expect(win.locator("[data-testid=current-bot]")).toContainText("HiBot");

    // 已归档里能找到它
    await win.locator("[data-testid=open-archived]").click();
    const archived = win.locator("[data-testid=archived-item]");
    await expect(archived).toHaveCount(1);
    await expect(archived.first()).toContainText("小周");

    // 恢复
    await win.locator("[data-testid=archived-restore]").first().click();
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2, { timeout: 10_000 });

    // 聊天记录还在：点进去能看到归档前那句话
    await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("小周的暗号", {
      timeout: 10_000,
    });
  } finally {
    await session.close();
  }
});

test("默认 Bot 不提供归档按钮", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1);
    await expect(win.locator("[data-testid=bot-archive]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test("重启后归档状态还在，不会自己回来", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-archive-restart-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await win.locator("[data-testid=bot-new]").click();
      await win.locator("[data-testid=bot-name]").fill("小周");
      await win.locator("[data-testid=bot-save]").click();
      await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2, { timeout: 10_000 });
      await win
        .locator("[data-testid=bot-row]")
        .filter({ hasText: "小周" })
        .locator("[data-testid=bot-archive]")
        .click();
      await win.locator("[data-testid=archive-confirm-ok]").click();
      await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1, { timeout: 10_000 });
      await session.closeKeepHome();
    }

    {
      const session = await openApp(home);
      const { win } = session;
      await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1, { timeout: 20_000 });
      await win.locator("[data-testid=open-archived]").click();
      await expect(win.locator("[data-testid=archived-item]")).toHaveCount(1);
      await session.closeKeepHome();
    }
  } finally {
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
  }
});
