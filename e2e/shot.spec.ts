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

test("截图：后台任务面板 @shot", async () => {
  // 转后台要等 5 秒、徽标轮询再等一轮：默认 60 秒对本用例太紧
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-jobs-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  // 输出用 ASCII：命令要穿过 env 与 Windows 命令行，中文容易被代码页搅成乱码
  const command = `node -e "console.log('building...'); setTimeout(() => {}, 60000)"`;
  const app = await electron.launch({
    args: [appRoot],
    env: {
      ...env,
      HIBOT_HEADLESS: "1",
      HIBOT_HOME: home,
      HIBOT_MOCK_SCRIPT: `tool_call:run_command:${JSON.stringify({ command })}`,
    },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=composer]").fill("把项目构建一下");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 30_000 });

    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=job-item]")).toHaveCount(1);
    await win.locator("[data-testid=job-view]").first().click();
    await expect(win.locator("[data-testid=job-output]")).toContainText("building", { timeout: 20_000 });
    await win.waitForTimeout(400);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/jobs-panel.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/jobs-panel-dark.png") });
    await win.locator("[data-testid=job-stop]").first().click();
  } finally {
    await app.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* 交给系统清理 */
    }
  }
});

test("截图：对话面板 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-sessions-"));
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

    const say = async (text: string): Promise<void> => {
      await win.locator("[data-testid=composer]").fill(text);
      await win.locator("[data-testid=composer]").press("Enter");
      await expect(win.locator("[data-testid=bot-text]").first()).toContainText(text, { timeout: 20_000 });
    };

    await say("这周要发的文案，帮我想三个标题");
    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new]").click();
    await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0, { timeout: 10_000 });
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 10_000 });
    await say("下周的排期，先列个草稿");

    await win.locator("[data-testid=open-sessions]").click();
    await expect(win.locator("[data-testid=session-item]")).toHaveCount(2, { timeout: 10_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/sessions-panel.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/sessions-panel-dark.png") });

    // 搜索命中：这一屏要展示"我记得它说过什么，但找不到在哪"
    await win.evaluate(() => document.documentElement.removeAttribute("data-theme"));
    await win.locator("[data-testid=session-search]").fill("排期");
    await expect(win.locator("[data-testid=search-hit]").first()).toBeVisible({ timeout: 10_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/sessions-search.png") });
  } finally {
    await app.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* 交给系统清理 */
    }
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
test("截图：网关列表与群成员 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-providers-"));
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

    // 两个网关：列表要能一眼看出谁是默认、密钥尾号、模型名
    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("公司网关");
    await win.locator("[data-testid=settings-baseurl]").fill("https://gateway.example.com/v1");
    await win.locator("[data-testid=settings-model]").fill("gpt-5.1");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-aaaa-1111");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });

    await win.locator("[data-testid=settings-provider-add]").click();
    await win.locator("[data-testid=settings-provider-name]").fill("个人网关");
    await win.locator("[data-testid=settings-baseurl]").fill("https://api.example.net/v1");
    await win.locator("[data-testid=settings-model]").fill("claude-sonnet-5");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-bbbb-2222");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(2, { timeout: 10_000 });
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/providers-panel.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/providers-panel-dark.png") });
    await win.evaluate(() => document.documentElement.removeAttribute("data-theme"));
    await win.getByRole("button", { name: "关闭" }).click();

    // 群成员：三人群里两个可退、一个是主 Bot
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("老李");
    await win.locator("[data-testid=bot-save]").click();
    await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();

    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new-group]").click();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await win.locator("[data-testid=composer]").fill("@HiBot 周会改到周四，你看下行不行");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(1, { timeout: 20_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await expect(win.locator("[data-testid=group-members]")).toBeVisible({ timeout: 10_000 });
    await win.locator("[data-testid=group-member-add]").selectOption({ index: 1 });
    await expect(win.locator("[data-testid=group-member-chip]")).toHaveCount(3, { timeout: 10_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/group-members.png") });
  } finally {
    await app.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* 交给系统清理 */
    }
  }
});
