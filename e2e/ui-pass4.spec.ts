import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完
  }
}

async function launch(home: string): Promise<{ app: Awaited<ReturnType<typeof electron.launch>>; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  if ((await win.locator("[data-testid=onboarding]").count()) > 0) {
    await win.locator("[data-testid=onboarding-skip]").click({ timeout: 5_000 }).catch(() => {});
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 10_000 });
  }
  return { app, win };
}

test("单聊输入 @ 不出候选，群聊输入 @ 出候选且空查询给空态", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-pass4-mention-"));
  const { app, win } = await launch(home);
  try {
    // 1:1 单聊：输入 @ 不应出现 mention-list 或「没有匹配的群成员」
    await win.locator("[data-testid=composer]").fill("@");
    await expect(win.locator("[data-testid=mention-list]")).toHaveCount(0);
    await expect(win.locator("[data-testid=mention-empty]")).toHaveCount(0);
    await win.locator("[data-testid=composer]").fill("");

    // 建第二个 Bot 并开群聊
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("产品经理");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("产品经理", { timeout: 10_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });
    await expect(win.locator("[data-testid=group-badge]")).toBeVisible({ timeout: 10_000 });

    // 群聊输入 @ 应出现候选
    await win.locator("[data-testid=composer]").fill("@");
    await expect(win.locator("[data-testid=mention-list]")).toBeVisible();
    await expect(win.locator("[data-testid=mention-option]")).toHaveCount(2);

    // 群聊输入不存在的人应出现空态
    await win.locator("[data-testid=composer]").fill("@不存在的人");
    await expect(win.locator("[data-testid=mention-empty]")).toBeVisible();
  } finally {
    await app.close().catch(() => {});
    cleanup(home);
  }
});

test("设置面板初始焦点不落关闭按钮、无重名分组且末项完整可见", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-pass4-settings-"));
  const { app, win } = await launch(home);
  try {
    await expect(win.locator("[data-testid=open-approvals]")).toContainText("待你处理");
    await expect(win.locator(".sidebar__count")).toHaveText("1 个");
    await expect(win.locator(".sidebar__solo-hint")).toBeVisible();

    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=settings-nav-search]")).toBeFocused();

    // 检查所有组标题与旗下项名不重名
    const dupes = await win.evaluate(() => {
      const groups = [...document.querySelectorAll(".preferences__group")];
      return groups.filter((group) => {
        const title = group.querySelector(".preferences__group-title")?.textContent?.trim();
        const items = [...group.querySelectorAll("button[data-settings-nav]")].map((b) => b.textContent?.trim());
        return title !== undefined && items.includes(title);
      }).length;
    });
    expect(dupes).toBe(0);

    // 最后一个导航项在导航区内完整可见（未被裁切）
    const clipped = await win.evaluate(() => {
      const nav = document.querySelector(".preferences__nav");
      const last = document.querySelector("[data-testid=settings-nav-update]");
      if (!nav || !last) return true;
      const navRect = nav.getBoundingClientRect();
      const lastRect = last.getBoundingClientRect();
      return lastRect.bottom > navRect.bottom + 1;
    });
    expect(clipped).toBe(false);
  } finally {
    await app.close().catch(() => {});
    cleanup(home);
  }
});
