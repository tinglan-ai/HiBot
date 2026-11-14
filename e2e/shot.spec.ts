import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

test("screenshot @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  // 截图用 echo 脚本：这张图要展示的是"对话长什么样"，不是"没配模型的报错长什么样"
  const app = await electron.launch({
    args: [appRoot],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    // 无头窗口里 CSS 动画不推进，弹层会停在 opacity:0；截图前关掉动画
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await win.locator(".pill", { hasText: "已连接" }).waitFor({ timeout: 20000 });

    await win.locator("[data-testid=composer]").fill("帮我把这周的销售数据整理成一个表格");
    await win.locator("[data-testid=composer]").press("Enter");
    await win.locator(".caret").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
    await win.waitForTimeout(500);

    await win.screenshot({ path: resolve(__dirname, "../.tmp/chat-light.png") });
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/chat-dark.png") });
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

/**
 * 新 UI 的截图。
 *
 * 断言"元素可见"抓不到"难看成什么样"：按钮有没有边框、弹层是不是横跨整窗、
 * 暗色下字和底是不是同一档亮度——这些只能人眼看图。
 */
test("截图：归档确认与已归档 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-archive-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: [appRoot],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-persona]").fill("你是后端工程师，回答带具体命令。");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await win.locator("[data-testid=composer]").fill("帮我看一下这个接口");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").first()).toBeVisible({ timeout: 20_000 });
    await win.waitForTimeout(300);

    await win
      .locator("[data-testid=bot-row]")
      .filter({ hasText: "小周" })
      .locator("[data-testid=bot-archive]")
      .click();
    await expect(win.locator("[data-testid=archive-confirm]")).toBeVisible();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/archive-confirm.png") });

    await win.locator("[data-testid=archive-confirm-ok]").click();
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1, { timeout: 10_000 });
    await win.locator("[data-testid=open-archived]").click();
    await expect(win.locator("[data-testid=archived-panel]")).toBeVisible();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/archived-panel.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/archived-panel-dark.png") });
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("截图：Bot 设置与人格历史 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-botset-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: [appRoot],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 先存一版人格，历史里才有东西；否则面板展示的是空态
    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=bot-persona]").fill("你负责后端。先给结论，再给能跑的命令；改代码前先读现有实现。");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=persona-version]").first()).toBeVisible({ timeout: 10_000 });
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/bot-settings.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/bot-settings-dark.png") });
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("截图：审批历史 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-history-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: [appRoot],
    env: {
      ...env,
      HIBOT_HEADLESS: "1",
      HIBOT_HOME: home,
      HIBOT_MOCK_SCRIPT: `tool_call:delete_path:${JSON.stringify({ path: "keep.txt" })}`,
    },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=composer]").fill("删掉 keep.txt");
    await win.locator("[data-testid=composer]").press("Enter");
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });

    await win.locator("[data-testid=open-approvals]").click();
    await win.locator("[data-testid=approvals-tab-history]").click();
    await expect(win.locator("[data-testid=history-item]")).toHaveCount(1, { timeout: 20_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/approvals-history.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/approvals-history-dark.png") });
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});