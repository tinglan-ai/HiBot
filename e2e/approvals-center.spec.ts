import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * 审批中心的真机验收。
 *
 * 要证明的是"事后管理"这件事真的成立：
 * 待审批的东西在别的会话里也能被看见，批准过的授权能查到、能撤销。
 */
async function openApp(script: string) {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-approvals-"));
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

test("「需要你」显示待办数量，能在面板里就地批准", async () => {
  const session = await openApp(script("delete_path", { path: "keep.txt" }));
  try {
    const { win } = session;
    await session.say("删掉 keep.txt");

    // 会话底部的卡照旧出现
    await expect(win.locator("[data-testid=approval-card]")).toBeVisible({ timeout: 20_000 });

    // 顶栏的数字徽标也要亮起来
    await expect(win.locator("[data-testid=approval-badge]")).toHaveText("1", { timeout: 10_000 });

    await win.locator("[data-testid=open-approvals]").click();
    const panel = win.locator("[data-testid=approvals-panel]");
    await expect(panel).toBeVisible();
    await expect(win.locator("[data-testid=pending-item]")).toHaveCount(1);

    // 在面板里就地拒绝：两条路径都能处理同一条审批
    await win.locator("[data-testid=pending-deny]").first().click();
    await expect(win.locator("[data-testid=pending-item]")).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=approval-badge]")).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await session.close();
  }
});

test("批准并记住之后，「已记住的授权」里能看到，也能撤销", async () => {
  const session = await openApp(script("run_command", { command: "git push --force origin main" }));
  try {
    const { win } = session;
    await session.say("推一下");

    await expect(win.locator("[data-testid=approval-card]")).toBeVisible({ timeout: 20_000 });
    // 破坏性命令允许"记住"
    await win.locator("[data-testid=approval-always]").click();
    await expect(win.locator("[data-testid=approval-card]")).toHaveCount(0, { timeout: 20_000 });

    await win.locator("[data-testid=open-approvals]").click();
    const grant = win.locator("[data-testid=grant-item]");
    await expect(grant).toHaveCount(1, { timeout: 20_000 });
    await expect(grant).toContainText("run_command");

    await win.locator("[data-testid=grant-revoke]").first().click();
    await expect(win.locator("[data-testid=grant-item]")).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await session.close();
  }
});
