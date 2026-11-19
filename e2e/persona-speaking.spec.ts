import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/** 说话式人格：一句话 → 模型改写 → 看 diff → 用这一版（仍要用户点保存才落库） */
async function openApp() {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-persona-chat-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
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

test("人格说话式是默认视图，改完能看 diff 并只替换草稿", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible();

    // 文档的默认是说话式：打开就是它，而不是 Markdown 大框
    await expect(win.locator("[data-testid=persona-view-chat]")).toHaveAttribute("aria-selected", "true");
    await expect(win.locator("[data-testid=persona-instruction]")).toBeVisible();

    // 先有一份人格可改：点模板
    await win.locator("[data-testid=bot-template]").first().click();
    await win.locator("[data-testid=persona-instruction]").fill("更简洁一点，别说套话");
    await win.locator("[data-testid=persona-rewrite]").click();

    // 模型回来之后先给 diff，不能直接覆盖草稿
    const diff = win.locator("[data-testid=persona-rewrite-diff]");
    await expect(diff).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=persona-rewrite-accept]")).toBeVisible();

    await win.locator("[data-testid=persona-rewrite-accept]").click();
    await expect(win.locator("[data-testid=persona-rewrite-note]")).toContainText("记得点保存");
    await expect(win.locator("[data-testid=persona-rewrite-diff]")).toHaveCount(0);

    // 换成 Markdown 视图能看到同一份草稿；没有点保存，直接取消要确认丢弃
    await win.locator("[data-testid=persona-view-markdown]").click();
    await expect(win.locator("[data-testid=bot-persona]")).not.toHaveValue("");
    await win.locator("[data-testid=bot-cancel]").click();
    await expect(win.locator("[data-testid=bot-confirm-discard]")).toBeVisible();
    await win.locator("[data-testid=bot-confirm-ok]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});
