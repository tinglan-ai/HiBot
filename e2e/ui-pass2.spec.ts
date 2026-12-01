import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 界面第二轮精修的真机验收。
 *
 * 这三件事单测都证明不了，只有真窗口说了算：
 * 1. 设置 nav 的筛选框真的筛掉了项、清空后真的回来（组件里"有搜索框"不等于"筛得动"）；
 * 2. 消息布局偏好切换后真的改到 <html> 并跨重启保留——上一轮"展开看原文"就是
 *    属性/契约对不上而单测一直绿的教训；
 * 3. 减少动态效果真的让动画停下：读的是 computed animation-name，不是 CSS 里有没有那句话。
 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：残留交给系统清理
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
  return { app, win };
}

/** 设置面板是懒加载的：先开面板，等 nav 挂上来 */
async function openSettings(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 20_000 });
  await expect(win.locator("[data-testid=settings-nav-search]")).toBeVisible({ timeout: 20_000 });
}

test("设置 nav 能筛：输入只剩匹配项，Esc 清空后全部回来", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-navfilter-"));
  const started = await launch(home);
  try {
    const { win } = started;
    await openSettings(win);

    const navItems = win.locator("[data-testid^=settings-nav-]").filter({ hasNot: win.locator("[data-testid=settings-nav-search]") });
    const total = await navItems.count();
    expect(total).toBeGreaterThan(5);

    // 筛一个肯定存在的中文关键词：结果必须变少，且留下的项里含有它
    const search = win.locator("[data-testid=settings-nav-search]");
    await search.fill("上下文");
    await expect(navItems.filter({ hasText: "上下文" }).first()).toBeVisible({ timeout: 10_000 });
    expect(await navItems.count()).toBeLessThan(total);

    // 筛一个必然没有的串：给的是人话空状态，不是一片空白
    await search.fill("zzz不存在的设置zzz");
    await expect(win.locator("[data-testid=settings-nav-empty]")).toBeVisible({ timeout: 10_000 });

    // Esc 清空后全部回来
    await search.press("Escape");
    await expect(navItems).toHaveCount(total, { timeout: 10_000 });
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});

test("消息布局切到扁平后落到 <html>，重启仍保持", async () => {
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-layout-"));
  let started = await launch(home);
  try {
    let { win } = started;
    await openSettings(win);
    await win.getByTestId("settings-nav-appearance").click();
    await expect(win.locator("[data-testid=message-layout-flat]")).toBeVisible({ timeout: 15_000 });

    // 默认是气泡
    expect(await win.evaluate(() => document.documentElement.getAttribute("data-message-layout"))).toBe("bubble");

    await win.locator("[data-testid=message-layout-flat]").click();
    await expect
      .poll(async () => await win.evaluate(() => document.documentElement.getAttribute("data-message-layout")), {
        timeout: 10_000,
      })
      .toBe("flat");

    // 走一遍真实重启：偏好进了 localStorage，重启后初始化时要读回来
    await started.app.close();
    started = await launch(home);
    win = started.win;
    await expect
      .poll(async () => await win.evaluate(() => document.documentElement.getAttribute("data-message-layout")), {
        timeout: 20_000,
      })
      .toBe("flat");
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});

test("减少动态效果：运行中状态点的 animation-name 真的是 none", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-reduced-"));
  const started = await launch(home);
  try {
    const { win } = started;

    // 先造一个"运行中"的侧栏状态点，否则这条用例在空库上什么也测不到
    await win.locator("[data-testid=composer]").fill("你好");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("收到", { timeout: 20_000 });

    // 打开减少动态效果，然后直接质问浏览器算出了什么
    await openSettings(win);
    await win.getByTestId("settings-nav-appearance").click();
    const toggle = win.locator("[data-testid=settings-reduced-motion]");
    await expect(toggle).toBeVisible({ timeout: 15_000 });
    if (!(await toggle.isChecked())) await toggle.check();
    await expect
      .poll(async () => await win.evaluate(() => document.documentElement.getAttribute("data-motion")), { timeout: 10_000 })
      .toBe("reduced");

    // 所有无限循环的装饰动画：算出 none 才算真的停
    const stillAnimating = await win.evaluate(() => {
      const selectors = [".bot-item__status--running", ".job__dot--running", ".feedback__bone::after", ".track__shine", ".pill__dot"];
      const running: string[] = [];
      for (const selector of selectors) {
        const element = document.querySelector(selector.replace("::after", ""));
        if (element === null) continue;
        const name = getComputedStyle(element).animationName;
        if (name !== "none") running.push(`${selector} → ${name}`);
      }
      return running;
    });
    expect(stillAnimating).toEqual([]);
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});
