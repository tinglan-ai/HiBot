import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * Bot 设置的真机验收。
 *
 * 之前 Bot 只能建、不能改：名字写错了只能归档重建，人格更是改不了。
 * 这里要证明三件事：改了就生效、档位不是摆设、人格改过还能回去。
 */
async function openApp(script = "echo", home = mkdtempSync(join(tmpdir(), "hibot-e2e-botset-"))) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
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
      /** 打开当前 Bot 的设置面板 */
      async edit(): Promise<void> {
        await win.locator("[data-testid=bot-edit]").click();
        await expect(win.locator("[data-testid=bot-form]")).toBeVisible();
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

test("改名字和档位真的生效，重启后还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-botset-restart-"));
  try {
    {
      const session = await openApp("echo", home);
      const { win } = session;

      await session.edit();
      await win.locator("[data-testid=bot-name]").fill("老周");
      await win.locator("[data-testid=bot-tier-readonly]").click();
      await win.locator("[data-testid=bot-save]").click();
      await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

      await expect(win.locator("[data-testid=current-bot]")).toContainText("老周", { timeout: 10_000 });
      await expect(win.locator("[data-testid=bot-item]").filter({ hasText: "老周" })).toHaveCount(1);

      // 再打开一次：表单里是改过的值，档位也选中了只读
      await session.edit();
      await expect(win.locator("[data-testid=bot-name]")).toHaveValue("老周");
      await expect(win.locator("[data-testid=bot-tier-readonly]")).toHaveAttribute("aria-pressed", "true");
      await win.locator("[data-testid=bot-cancel]").click();
      await session.closeKeepHome();
    }

    {
      const session = await openApp("echo", home);
      const { win } = session;
      await expect(win.locator("[data-testid=current-bot]")).toContainText("老周", { timeout: 20_000 });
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

test("把 Bot 设成只读之后，它真的跑不了命令", async () => {
  const session = await openApp(`tool_call:run_command:${JSON.stringify({ command: "echo hibot-tier" })}`);
  try {
    const { win } = session;

    // 新建一个 Bot 并把它设成只读
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("看客");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("看客", { timeout: 10_000 });

    await session.edit();
    await win.locator("[data-testid=bot-tier-readonly]").click();
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    // 模型要跑命令：档位判定应该在执行前就拒绝，不是弹审批让用户点
    await session.say("跑个命令");
    const card = win.locator("[data-testid=tool-card]");
    await expect(card).toHaveCount(1, { timeout: 20_000 });
    await expect(card).toContainText("已拒绝");
    await expect(card).toContainText("只读");
  } finally {
    await session.close();
  }
});

test("改到一半点取消会先问，不会直接把草稿丢掉", async () => {
  const session = await openApp("echo");
  try {
    const { win } = session;
    await session.edit();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await win.locator("[data-testid=bot-persona]").fill("写了一半的人格");

    await win.locator("[data-testid=bot-cancel]").click();
    await expect(win.locator("[data-testid=bot-confirm-discard]")).toBeVisible();

    // 继续编辑：弹层还在，刚写的内容也还在
    await win.locator("[data-testid=bot-confirm-cancel]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible();
    await expect(win.locator("[data-testid=bot-persona]")).toHaveValue("写了一半的人格");

    // 再来一次，这次确认放弃
    await win.locator("[data-testid=bot-cancel]").click();
    await win.locator("[data-testid=bot-confirm-ok]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test("人格改过之后能回滚到上一版", async () => {
  const session = await openApp("echo");
  try {
    const { win } = session;

    await session.edit();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await win.locator("[data-testid=bot-persona]").fill("第一版：先给结论，别铺垫。");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    await session.edit();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await win.locator("[data-testid=bot-persona]").fill("第二版：多说一点背景。");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    // 历史里至少两版：初始空人格 + 第一版 + 第二版
    await session.edit();
    // 历史默认收起（它不该占首屏），要看版本先展开
    await win.locator("[data-testid=persona-history] summary").click();
    const items = win.locator("[data-testid=persona-version]");
    await expect(items.first()).toBeVisible({ timeout: 10_000 });
    expect(await items.count()).toBeGreaterThanOrEqual(2);

    // 按内容找「第一版」：不依赖位置，也不会误点创建时的空人格
    await win
      .locator("[data-testid=persona-version]")
      .filter({ hasText: "第一版" })
      .locator("[data-testid=persona-restore]")
      .click();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/第一版/, { timeout: 10_000 });

    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    // 关掉重开，人格确实是回滚后的那一版（不是只改了表单）
    await session.edit();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/第一版/);
  } finally {
    await session.close();
  }
});
