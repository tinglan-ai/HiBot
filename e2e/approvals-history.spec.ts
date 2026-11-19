import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * 审批历史的真机验收。
 *
 * 待审批面板只回答"现在有几件事等我"，回答不了"上周它想删我什么、我拒了没有"。
 * 这里证明：处理完的审批没有消失，而是进了历史，且带着结论和是谁想做的。
 */
async function openApp(script: string) {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-history-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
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

const script = (tool: string, args: Record<string, unknown>): string =>
  `tool_call:${tool}:${JSON.stringify(args)}`;

test("拒绝过的操作出现在「已处理」里，带着结论和发起它的 Bot", async () => {
  const session = await openApp(script("delete_path", { path: "keep.txt" }));
  try {
    const { win } = session;
    await session.say("删掉 keep.txt");

    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });

    // 待办清空了，但历史里要留痕
    await win.locator("[data-testid=open-approvals]").click();
    await win.locator("[data-testid=approvals-tab-history]").click();

    const item = win.locator("[data-testid=history-item]");
    await expect(item).toHaveCount(1, { timeout: 20_000 });
    await expect(item.first()).toContainText("keep.txt");
    await expect(win.locator("[data-testid=history-status]").first()).toHaveText(/已拒绝/);
    // 用户认的是 Bot 的名字，不是会话 id
    await expect(item.first()).toContainText("HiBot");

    // 待办页签仍然是空的
    await win.locator("[data-testid=approvals-tab-pending]").click();
    await expect(win.locator("[data-testid=pending-item]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test("允许一次也会进历史，和被拒绝的区分得清清楚楚", async () => {
  const session = await openApp(script("delete_path", { path: "keep.txt" }));
  try {
    const { win } = session;
    await session.say("删掉 keep.txt");

    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator("[data-testid=approval-once]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });

    await win.locator("[data-testid=open-approvals]").click();
    await win.locator("[data-testid=approvals-tab-history]").click();
    await expect(win.locator("[data-testid=history-item]")).toHaveCount(1, { timeout: 20_000 });
    await expect(win.locator("[data-testid=history-status]").first()).toHaveText(/已允许/);
  } finally {
    await session.close();
  }
});
