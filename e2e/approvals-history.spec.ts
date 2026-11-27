import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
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
      /** 数据目录（工作区在 <home>/workspace）：用例要能在卡片弹出后换掉目标文件 */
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

/**
 * A2 的真机验收：批准之后、执行之前世界变了。
 *
 * 这里要证明的是"账本不再撒谎"——用户确实点过批准，但那一次删除一次都没执行，
 * 历史里不能只写「已批准」。构造手法与单测一致：把目标换成一个指向 .git 的联接，
 * 执行前的复核（红线 8）就会判出"这个目录不允许访问"，从而改判。
 */
test("批准后文件被换掉：历史写「复核未通过」而不是「已批准」", async () => {
  const session = await openApp(script("delete_path", { path: "keep.txt", recursive: true }));
  try {
    const { win, home } = session;
    // 工作区路径与宿主一致：<HIBOT_HOME>/workspace
    const workspace = join(home, "workspace");
    mkdirSync(join(workspace, "keep.txt"), { recursive: true });
    mkdirSync(join(workspace, ".git"), { recursive: true });

    await session.say("删掉 keep.txt");
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });

    // 用户还在看卡片：目标被换成指向 .git 的联接（Windows 上 junction 不需要管理员权限）
    rmSync(join(workspace, "keep.txt"), { recursive: true, force: true });
    symlinkSync(join(workspace, ".git"), join(workspace, "keep.txt"), "junction");

    await card.locator("[data-testid=approval-once]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });

    await win.locator("[data-testid=open-approvals]").click();
    await win.locator("[data-testid=approvals-tab-history]").click();

    const status = win.locator("[data-testid=history-status]").first();
    await expect(status).toContainText("复核未通过", { timeout: 20_000 });
    // 用户批准过这件事不能消失：只写「复核未通过」会让人以为自己没批过
    await expect(status).toContainText("已批准");
    // 原因要能看到：否则用户只能猜是哪条规则变了
    await expect(win.locator("[data-testid=history-revoked-reason]")).toContainText("不允许访问");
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
