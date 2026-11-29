import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
  type Route,
} from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));


test("screenshot @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  // 截图用 echo 脚本：这张图要展示的是"对话长什么样"，不是"没配模型的报错长什么样"
  const app = await electron.launch({
    args: electronArgs(home),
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
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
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
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=persona-view-markdown]").click();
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
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});

test("截图：Bot 设置与人格历史 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-botset-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 先存一版人格，历史里才有东西；否则面板展示的是空态
    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await win.locator("[data-testid=bot-persona]").fill("你负责后端。先给结论，再给能跑的命令；改代码前先读现有实现。");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    await win.locator("[data-testid=bot-edit]").click();
    // 人格历史默认收起；这张图要展示"历史里有版本可回滚"，所以先展开
    await win.locator("[data-testid=persona-history] summary").click();
    await expect(win.locator("[data-testid=persona-version]").first()).toBeVisible({ timeout: 10_000 });
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/bot-settings.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/bot-settings-dark.png") });
  } finally {
    await app.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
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
    args: electronArgs(home),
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
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

test("截图：对话面板 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-sessions-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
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
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

test("截图：审批历史 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-history-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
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
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
test("截图：网关列表与群成员 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-providers-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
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
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});
test("截图：人格分项填写与 @ 联想 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-persona-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 先存一段"老人格"（没有四个标准标题）：切到分项视图时，它应该整段落在"你是谁"里
    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=persona-view-markdown]").click();
    await win.locator("[data-testid=bot-persona]").fill("你是小林，跨境电商文案。说话简短，先给结论。改稿前先读原文。");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=persona-view-form]").click();
    await expect(win.locator("[data-testid=persona-field-who]")).toHaveValue(/小林/);
    // 四栏在面板下半段：不滚过去，截图只能拍到第一栏的标签，看不出这是四个框
    await win.locator("[data-testid=persona-field-avoid]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/persona-form.png") });

    // 分项视图改一格：其余段落必须原样保留
    await win.locator("[data-testid=persona-field-style]").fill("先给结论，一句废话都不要。");
    // 改过就要能看 diff：这是文档 §5.1 的硬要求
    const diff = win.locator("[data-testid=persona-diff]");
    await expect(diff).toBeVisible();
    await diff.locator("summary").click();
    // 只列改动行：原"风格"栏是空的，改完多出标题与那一句，所以至少有一条 + 与零条 −
    expect(await diff.locator(".persona-diff-line--add").count()).toBeGreaterThan(0);
    await expect(diff.locator(".persona-diff-line--del")).toHaveCount(0);
    await diff.scrollIntoViewIfNeeded();
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/persona-diff.png") });

    await win.locator("[data-testid=persona-view-markdown]").click();
    await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/一句废话都不要/);
    await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/改稿前先读原文/);
    // 改过就是脏的：取消要先确认放弃，别让这张图把草稿带进后面的步骤
    await win.locator("[data-testid=bot-cancel]").click();
    await win.locator("[data-testid=bot-confirm-ok]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    // @ 联想：建两个同事，群里打 @ 就能看到名字
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new-group]").click();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await win.locator("[data-testid=composer]").fill("这个方案 @");
    await expect(win.locator("[data-testid=mention-list]")).toBeVisible();
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/mention-list.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/mention-list-dark.png") });
  } finally {
    await app.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
test("截图：头像与人格说话式 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-avatar-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=avatar-picker]")).toBeVisible();
    await win.locator("[data-testid=avatar-picker]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/avatar-picker.png") });

    // 说话式：先点模板有一份人格，再写一句要求；截图展示默认视图与输入框
    await win.locator("[data-testid=bot-template]").first().click();
    await win.locator("[data-testid=persona-instruction]").fill("更简洁一点，不要说套话");
    await win.locator("[data-testid=persona-editor]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/persona-speaking.png") });
  } finally {
    await app.close();
    try {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

test("截图：群里正在输入 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-typing-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo", HIBOT_MOCK_DELAY_MS: "800" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new-group]").click();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await win.locator("[data-testid=composer]").fill("周会改到周四，你们看下行不行");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=typing]")).toBeVisible({ timeout: 15_000 });
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/group-typing.png") });
  } finally {
    await app.close();
    try {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

/**
 * 审批卡与任务中心的新信息走查。
 *
 * 这两个面板本轮都加了内容：审批卡多了「影响面」「高危标记」「可复制的绝对路径」，
 * 任务中心从后台任务面板升级成有分组与时间线的台账。
 * 断言只能证明元素在，看不出"挤成一团"或"红字压白底"——所以每轮留一张图人眼看。
 */
test("截图：审批卡影响面与任务中心 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-approval-info-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  // 危险命令要触发审批；长命令会转后台变成任务
  const script = `tool_call:run_command:${JSON.stringify({ command: "rmdir /s /q build" })}`;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=composer]").fill("把 build 目录清理掉");
    await win.locator("[data-testid=composer]").press("Enter");
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/approval-card.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/approval-card-dark.png") });
  } finally {
    await app.close();
    try {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});


/**
 * 快捷键速查浮层（Ctrl+/）。
 *
 * 四组说明是纯文本，只能靠人眼判断"分组标题与条目是否挤在一起、暗色下是否读得清"。
 */
test("截图：快捷键速查浮层 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-keymap-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.keyboard.press("Control+/");
    await expect(win.locator("[data-testid=keymap-overlay]")).toBeVisible({ timeout: 10_000 });
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/keymap-overlay.png") });

    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/keymap-overlay-dark.png") });
  } finally {
    await app.close();
    try {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

/**
 * 命令面板与外观设置的截图（M2 这一轮新增的两个最"看得见"的面）。
 *
 * 面板是"一按就出"的东西，它的排版、分组标题、键帽、选中态只能人眼看；
 * 外观区的主题分段控件与 8 个色块同理——断言能过而界面难看，是最容易发生的浪费。
 */
test("截图：命令面板与外观设置 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-command-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.keyboard.press("Control+k");
    await expect(win.locator("[data-testid=command-palette]")).toBeVisible({ timeout: 10_000 });
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/command-palette.png") });

    // 打字筛选：中文关键词命中的分组与高亮态
    await win.locator("[data-testid=command-input]").fill("主题");
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/command-palette-filter.png") });

    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0);

    // 外观区：主题三选 + 8 个色块 + 减少动效
    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 10_000 });
    await win.getByTestId("settings-nav-appearance").click();
    await win.locator("[data-testid=accent-teal]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/settings-appearance.png") });

    // 「系统」区（托盘 / 自启 / 窗口记忆）：滚到底才看得到，浅色先拍一张
    await win.getByTestId("settings-nav-system").click();
    await win.locator("[data-testid=settings-close-tray]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/settings-system.png") });

    // 换主题色 + 换深色，看一眼"同一块界面在另一套色下的分量"
    await win.getByTestId("settings-nav-appearance").click();
    await win.locator("[data-testid=accent-teal]").click();
    await win.locator("[data-testid=theme-mode-dark]").click();
    await win.waitForTimeout(250);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/settings-appearance-dark.png") });

    // 收尾用 Esc：设置面板的关闭按钮不是这一支的重点，别为截图给按钮加 testid
    await win.keyboard.press("Escape");
  } finally {
    await app.close();
    try {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

/**
 * 改键面板与档位上限的截图。
 *
 * 这两处都是"说了实话"的界面：改键面板要让人相信冲突提示真的会拦，
 * 档位上限要让人一眼看出"选了也不会生效"。这类"以文字承担全部信息"的界面，
 * 断不出来"难看成什么样"，只能人眼看。
 */
test("截图：改键面板与档位上限 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-keymap-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.keyboard.press("Control+/");
    await expect(win.locator("[data-testid=keymap-overlay]")).toBeVisible({ timeout: 10_000 });
    await win.locator("[data-testid=keymap-customize]").click();
    await expect(win.locator("[data-testid=keymap-settings]")).toBeVisible({ timeout: 10_000 });
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/keymap-settings.png") });

    // Esc 先从改键界面退回速查表（两层，各自一个弹层），再按一次才真的关掉
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=keymap-settings]")).toHaveCount(0);
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=keymap-overlay]")).toHaveCount(0);

    // Bot 设置里的档位上限：选「完全」当场说明它不会生效
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
    await win.locator("[data-testid=bot-tier-full]").click();
    await win.locator("[data-testid=bot-tier]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/bot-tier-cap.png") });
  } finally {
    await app.close();
    try {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
      }
    } catch {
      /* 交给系统清理 */
    }
  }
});

/* ========================================================================== *
 * 本轮补齐：把过去五六轮新增的界面放进走查（M3「可靠」收尾）
 *
 * 这些块有一个共同点：断言全都能过，但"难看成什么样"没人看过——
 * 一张五列的表、一颗带星号的金额、一排三档权限按钮、一条等宽路径加「复制」、
 * 一条被放弃的消息、两枚结论相反的能力徽标、四块"没读到 + 重试"。
 * 截图不是回归基线（.tmp/ 不进仓库），它是这一轮人眼要过一遍的清单。
 * ========================================================================== */

const SHOT_DIR = resolve(__dirname, "../.tmp");

/** 无头窗口里 CSS 过渡/动画不推进（停在第一帧）：拍照前一律关掉，与上面既有写法一致 */
const NO_ANIM_STYLE = "*,*::before,*::after{animation:none!important;transition:none!important}";

/** Windows 上 Electron 刚退出时文件可能还被占着：收尾失败不该让一条已通过的用例判红 */
function cleanupHome(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // 临时目录残留交给系统清理
  }
}

interface ShotApp {
  app: ElectronApplication;
  win: Page;
  close: () => Promise<void>;
}

/**
 * 起应用 + 等宿主连上 + 关动画。
 *
 * 与文件里每条用例逐字相同的那几行抽在这里：本轮新增 8 条，再抄 8 遍只会让
 * "这条用例想拍什么"更难看清。extraEnv 必须由调用方写全：有几条要的恰恰是
 * **没有** HIBOT_MOCK_SCRIPT 的真实网关路径（注入的替身只有一个 provider）。
 */
async function launchShot(sandbox: string, extraEnv: Record<string, string>): Promise<ShotApp> {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-" + sandbox + "-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, ...extraEnv },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: NO_ANIM_STYLE });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      app,
      win,
      async close(): Promise<void> {
        await app.close().catch(() => undefined);
        cleanupHome(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    cleanupHome(home);
    throw error;
  }
}

/** 亮一张、暗一张：命名沿用 <名字>-light/-dark，拍完把主题交还原样（后面的断言靠它） */
async function shotLightDark(win: Page, name: string): Promise<void> {
  await win.waitForTimeout(250);
  await win.screenshot({ path: join(SHOT_DIR, name + "-light.png") });
  await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await win.waitForTimeout(250);
  await win.screenshot({ path: join(SHOT_DIR, name + "-dark.png") });
  await win.evaluate(() => document.documentElement.removeAttribute("data-theme"));
}

/**
 * 假网关：说 OpenAI 协议的真 HTTP 服务，回一句话，并在最后一个 chunk 里带上 usage。
 *
 * 为什么不用 HIBOT_MOCK_SCRIPT：注入的替身只有一个 provider id，"按网关"这张表
 * 在它面前只会剩一行——而这一轮要人眼看的就是"两行不同网关、谁贵、星号长什么样"。
 * usage 故意给 200k 输入 / 100k 输出：小额时两行都是 <$0.01，比不出大小。
 */
async function startFakeGateway(model: string, reply: string): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content: reply } }] }) +
        "\n\ndata: " +
        JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 200_000, completion_tokens: 100_000 },
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: "http://127.0.0.1:" + String(address.port) + "/v1",
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * 用量「按网关」：两行不同网关，其中一行是价格表里没有的型号（金额带星号）。
 *
 * 要说清的两件事只有图能看出来：五列挨在一起时哪一列最该被读到（金额），
 * 以及那颗星号和表下面那句解释是不是一眼能连起来。
 */
test("截图：用量按网关（含「≈ $X*」与星号说明） @shot", async () => {
  test.setTimeout(300_000);
  const expensive = await startFakeGateway("gpt-4o", "贵网关的回话");
  const unknown = await startFakeGateway("acme-pro-1", "小众网关的回话");
  // 不设 HIBOT_MOCK_SCRIPT：要的就是"用户自己配的网关"这条真实路径
  const session = await launchShot("usage-provider", {});
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("贵网关");
    await win.locator("[data-testid=settings-baseurl]").fill(expensive.baseURL);
    await win.locator("[data-testid=settings-model]").fill("gpt-4o");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-cost-1111");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });

    await win.locator("[data-testid=settings-provider-add]").click();
    await win.locator("[data-testid=settings-provider-name]").fill("小众网关");
    await win.locator("[data-testid=settings-baseurl]").fill(unknown.baseURL);
    await win.locator("[data-testid=settings-model]").fill("acme-pro-1");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-cost-2222");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(2, { timeout: 10_000 });
    await win.getByRole("button", { name: "关闭" }).click();
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 默认 Bot 走默认网关（贵那家）
    await win.locator("[data-testid=composer]").fill("第一句");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("贵网关的回话", { timeout: 30_000 });

    // 新开一只 Bot 指定走小众那家，再聊一句：两行才都是"有人真的在用"
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小贵");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小贵", { timeout: 10_000 });
    await win.locator("[data-testid=current-bot]").click();
    await expect(win.locator("[data-testid=bot-provider]")).toBeVisible({ timeout: 10_000 });
    await win.locator("[data-testid=bot-provider]").selectOption({ label: "小众网关（acme-pro-1）" });
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

    await win.locator("[data-testid=composer]").fill("第二句");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("小众网关的回话", { timeout: 30_000 });

    await win.locator("[data-testid=open-settings]").click();
    await win.getByTestId("settings-nav-usage").click();
    const table = win.locator("[data-testid=usage-by-provider]");
    await expect(table).toBeVisible({ timeout: 20_000 });
    const rows = win.locator("[data-testid=usage-provider-row]");
    await expect(rows).toHaveCount(2, { timeout: 20_000 });
    // 钱多的在前：价格表里有的是 $1.50，没有的按默认中档估出 $1.20
    await expect(rows.nth(0).locator("[data-testid=usage-provider-cost]")).toHaveText("≈ $1.50");
    await expect(rows.nth(1).locator("[data-testid=usage-provider-cost]")).toHaveText("≈ $1.20*");
    // 星号必须当面解释：不解释的星号等于没写
    await expect(win.locator("[data-testid=settings-usage]")).toContainText("不在内置价格表里");

    await table.scrollIntoViewIfNeeded();
    await shotLightDark(win, "usage-by-provider");
  } finally {
    await session.close();
    await expensive.close().catch(() => undefined);
    await unknown.close().catch(() => undefined);
  }
});

/**
 * 设置里的「权限」区：三档 + 「完全」的警示 + 「当前来源」。
 *
 * 这一块全是"以文字承担全部代价"的界面：三档的说明、警示句、来源那一行。
 * 能不能一眼读完、警示是不是压住了别的字，只有图说了算。
 */
test("截图：设置里的权限区 @shot", async () => {
  test.setTimeout(120_000);
  const session = await launchShot("permission", { HIBOT_MOCK_SCRIPT: "echo" });
  try {
    const { win } = session;
    await win.locator("[data-testid=open-settings]").click();
    await win.getByTestId("settings-nav-permission").click();
    const section = win.locator("[data-testid=settings-permission]");
    await expect(section).toBeVisible({ timeout: 15_000 });
    await expect(win.locator("[data-testid=settings-permission-workspace]")).toBeEnabled({ timeout: 15_000 });
    await section.scrollIntoViewIfNeeded();
    // 第一张：默认值。这张要能看出「当前来源：默认值」与「你设置的」是两件事
    await win.waitForTimeout(250);
    await win.screenshot({ path: join(SHOT_DIR, "permission-default-light.png") });

    // 第二张：选「完全」。警示 + 「已生效」+ 「你设置的」必须同屏，用户才能自己判断值不值
    await win.locator("[data-testid=settings-permission-full]").click();
    await expect(win.locator("[data-testid=settings-permission-warn]")).toBeVisible({ timeout: 15_000 });
    await expect(win.locator("[data-testid=settings-permission-source]")).toContainText("你设置的");
    await section.scrollIntoViewIfNeeded();
    await shotLightDark(win, "permission-full");
  } finally {
    await session.close();
  }
});

/**
 * 群聊摘要块：一句话 + 要点 + 「之后还有 N 条」。
 *
 * 摘要块是这一轮新加的"群是什么"的元信息，三行字挤在成员胶囊与列表之间：
 * 层级分不分得清（总述 / 要点 / 元信息）、N 条那句提不提醒得到人，只能看图。
 */
test("截图：群聊摘要 @shot", async () => {
  test.setTimeout(240_000);
  const session = await launchShot("group-summary", { HIBOT_MOCK_SCRIPT: "summary" });
  try {
    const { win } = session;
    const say = async (text: string): Promise<void> => {
      await win.locator("[data-testid=composer]").fill(text);
      await win.locator("[data-testid=composer]").press("Enter");
    };

    // 两人群才叫"群"：新建一只 Bot，再把它拉进群
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await say("周五交周报。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
    await say("记得补测试。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(4, { timeout: 30_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=group-summary-generate]").click();
    await expect(win.locator("[data-testid=group-summary-text]")).toBeVisible({ timeout: 20_000 });
    // 收起面板再聊一句：这一条落在摘要覆盖点之后，「之后还有 N 条」才有内容
    await win.getByTestId("sessions-panel").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
    await say("再加一条：周三评审。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(6, { timeout: 30_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await expect(win.locator("[data-testid=group-summary-meta]")).toContainText("之后还有 3 条新的", {
      timeout: 20_000,
    });
    await win.locator("[data-testid=group-summary]").scrollIntoViewIfNeeded();
    await shotLightDark(win, "group-summary");
  } finally {
    await session.close();
  }
});

/** 一条超过 5 秒的命令：5 秒窗口一过就转后台，任务中心才有一条可展开的任务 */
const LONG_COMMAND = "node -e \"console.log('bg');setTimeout(() => {}, 60000)\"";

/** 拼一帧 SSE：计划里的调用 / 收尾那句话都从这儿出去 */
function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n" +
    "data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] }) + "\n\n" +
    "data: [DONE]\n\n"
  );
}

/**
 * 按"请求里已经带了几个 tool 结果"往下走的假网关（抄 task-steps.spec 的形状）。
 *
 * 内置的脚本化 Provider 只在第一轮发一个 tool_call，而这里要的是**一轮两步**：
 * 先写文件、再跑一条转后台的长命令——步骤（2）与产物（1）同时在场才值得拍。
 */
async function startScriptedGateway(
  plan: Array<{ name: string; args: Record<string, unknown> }>,
): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "shot-model" }] }));
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      let toolResults = 0;
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ role?: string }> };
        toolResults = (parsed.messages ?? []).filter((message) => message.role === "tool").length;
      } catch {
        // 读不出 body 就当第一轮：至少让它拿到计划里的第一个调用
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const call = plan[toolResults];
      if (call === undefined) {
        res.end(frame({ content: "都办好了。" }, "stop"));
        return;
      }
      res.end(
        frame(
          {
            tool_calls: [
              {
                index: 0,
                id: "call_" + String(toolResults + 1),
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          },
          "tool_calls",
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: "http://127.0.0.1:" + String(address.port) + "/v1",
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * 任务详情的「步骤（N）」与「产物（N）」。
 *
 * 这一块最该人眼看的不是数字，是那一列路径：等宽字体、长路径会不会把「复制」挤出去、
 * 步骤圆点与时间线的圆点长得是不是同一套。
 */
test("截图：任务详情的步骤与产物 @shot", async () => {
  test.setTimeout(240_000);
  const report = "# 报告\n写完了一版\n";
  const gateway = await startScriptedGateway([
    { name: "write_file", args: { path: "report.md", content: report } },
    { name: "run_command", args: { command: LONG_COMMAND } },
  ]);
  // 不设 HIBOT_MOCK_SCRIPT：一轮要发两个工具调用，只有这个假网关做得到
  const session = await launchShot("task-steps", {});
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    // 配网关走宿主接口 + 重载：渲染器在挂载时读"模型配了没有"，否则向导会盖住对话区
    const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    const saved = await fetch(bridge.origin + "/v1/settings/model", {
      method: "PUT",
      headers: { authorization: "Bearer " + bridge.token, "content-type": "application/json" },
      body: JSON.stringify({ baseURL: gateway.baseURL, model: "shot-model", apiKey: "sk-shot-step-0001" }),
    });
    expect(saved.status).toBe(200);
    await win.reload();
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    // reload 会把关动画那段样式一起冲掉：截图前补回来
    await win.addStyleTag({ content: NO_ANIM_STYLE });

    await win.locator("[data-testid=composer]").fill("写一份报告，然后跑一下构建");
    await win.locator("[data-testid=composer]").press("Enter");

    // 任务要 5 秒后才转后台，列表再轮询一轮：所以上面给了 240 秒
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 60_000 });
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=job-item]")).toHaveCount(1);
    await win.locator("[data-testid=job-view]").first().click();

    await expect(win.locator("[data-testid=task-step]")).toHaveCount(2, { timeout: 20_000 });
    await expect(win.locator("[data-testid=task-artifact]")).toHaveCount(1);
    // 「复制」必须在场：它和等宽路径是同一行，挤掉谁这张图都看得出来
    await expect(win.locator("[data-testid=task-artifact]").first()).toContainText("复制");

    await win.locator("[data-testid=task-artifacts]").scrollIntoViewIfNeeded();
    await shotLightDark(win, "task-steps");

    // 收尾：别留一个 60 秒的孤儿命令（失败也不该让截图判红）
    await win.locator("[data-testid=job-stop]").first().click().catch(() => undefined);
  } finally {
    await session.close();
    await gateway.close().catch(() => undefined);
  }
});

/**
 * 待发消息的失败态：「有 N 条没能发出去」+「重新发送」。
 *
 * 这是"用户写的话差点被丢掉"那一屏：一段警示 + 一条原文 + 一颗补救按钮，
 * 三者挤在输入框上方几行里。挤成一团或红字压暗底，只能看图。
 */

/** 用户消息的落地接口 POST /v1/sessions/:id/messages（同路径的 GET 是"读历史"，必须放行） */
const isSendMessageUrl = (url: URL): boolean => /^\/v1\/sessions\/[^/]+\/messages$/.test(url.pathname);

/** 读历史：/v1/sessions/<id>/messages 的 GET（id 是随机的，只认后缀） */
const isMessagesUrl = (url: URL): boolean => url.pathname.endsWith("/messages");

/** 宿主回 400：参数/长度这类错误，等多久都不会变好——这也是"被放弃"那一类的制造方式 */
const rejectWith400 = (route: Route): Promise<void> =>
  route.request().method() === "POST"
    ? route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ detail: "消息太长：超过 4096 字" }),
      })
    : route.continue();

test("截图：待发消息的失败态 @shot", async () => {
  test.setTimeout(120_000);
  const session = await launchShot("outbox-failed", { HIBOT_MOCK_SCRIPT: "echo" });
  try {
    const { win } = session;
    const composer = win.locator("[data-testid=composer]");

    // 先在界面层断网，让这句话走真实的待发路径进队列（黄条 + 待发气泡）
    await win.evaluate(() => {
      (window as unknown as { __hibotForceOffline?: boolean }).__hibotForceOffline = true;
    });
    await expect(win.locator("[data-testid=offline-banner]")).toBeVisible({ timeout: 10_000 });
    await composer.fill("把上周的复盘整理成三条结论");
    await composer.press("Enter");
    await expect(win.locator("[data-testid=pending-bubble]")).toHaveCount(1);

    // 连回来时这一条撞上 400：它必须离开队列，但界面要说清为什么、留一颗补救按钮
    await win.route(isSendMessageUrl, rejectWith400);
    await win.evaluate(() => {
      (window as unknown as { __hibotForceOffline?: boolean }).__hibotForceOffline = false;
    });
    await expect(win.locator("[data-testid=pending-discarded]")).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=pending-discarded-text]")).toContainText("有 1 条没能发出去");

    await shotLightDark(win, "pending-discarded");

    // 拍完就撤：route 留着会把后面所有发送都打回去（这一条用例自己的断言也靠它）
    await win.unroute(isSendMessageUrl);
  } finally {
    await session.close();
  }
});

/**
 * 模型能力徽标：工具 / 流式两枚。
 *
 * 故意用"工具支持、流式被降级"这个自相矛盾的网关：两枚徽标颜色不同、结论相反，
 * 而这正是设计要的样子（合成一句"部分支持"用户就不知道该换模型还是换网关）。
 * 两枚并排、色块深浅、旁边那句检测说明挤不挤，只能看图。
 */
async function startDowngradingGateway(): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m-default" }] }));
      return;
    }
    req.resume();
    // 收得下 tools、也收得下 stream:true，但从不说话事件流：整块 JSON 是它唯一的形状
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: "http://127.0.0.1:" + String(address.port) + "/v1",
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

test("截图：模型能力徽标 @shot", async () => {
  test.setTimeout(180_000);
  const gateway = await startDowngradingGateway();
  const session = await launchShot("capability", {});
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("会降级的网关");
    await win.locator("[data-testid=settings-baseurl]").fill(gateway.baseURL);
    await win.locator("[data-testid=settings-model]").fill("m-default");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-cap-0001");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });
    await win.getByRole("button", { name: "关闭" }).click();
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 徽标在 Bot 设置的模型名那一格下面：这里才是用户"发现该换模型"的地方
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("未检测");
    await win.locator("[data-testid=model-probe]").click();
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("支持工具", { timeout: 20_000 });
    await expect(win.locator("[data-testid=model-capability-stream]")).toHaveText("流式：不支持");

    await win.locator("[data-testid=model-capability]").scrollIntoViewIfNeeded();
    await shotLightDark(win, "model-capability");
  } finally {
    await session.close();
    await gateway.close().catch(() => undefined);
  }
});

/**
 * 四个浮层的读失败态（"没读到 + 重试"）。
 *
 * 最该人眼看的不是"错误态在不在"，而是**它和空态长得像不像**：
 * 四块错误态用的是同一套组件、四句不同的话，并排看一遍就知道文案层级对不对、
 * 重试按钮在暗色下还看不看得见。顺序上把对话区放最后：它会在消息流里留一块永久的错误。
 */
async function failEndpoint(win: Page, pathname: string): Promise<(url: URL) => boolean> {
  const match = (url: URL): boolean => url.pathname === pathname;
  await win.route(match, (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ code: "INTERNAL", detail: "截图走查：这条接口被故意打回 500。" }),
    }),
  );
  return match;
}

test("截图：四个浮层的读失败态 @shot", async () => {
  test.setTimeout(180_000);
  const session = await launchShot("load-errors", { HIBOT_MOCK_SCRIPT: "echo" });
  try {
    const { win } = session;

    // ① 任务列表
    const tasksMatch = await failEndpoint(win, "/v1/tasks");
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=task-load-error]")).toBeVisible({ timeout: 10_000 });
    await shotLightDark(win, "error-tasks");
    await win.unroute(tasksMatch);
    await win.locator("[data-testid=jobs-panel]").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(win.locator("[data-testid=jobs-panel]")).toHaveCount(0);

    // ② 已归档
    const archivedMatch = await failEndpoint(win, "/v1/agents/archived");
    await win.locator("[data-testid=open-archived]").click();
    await expect(win.locator("[data-testid=archived-panel]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=archived-load-error]")).toBeVisible({ timeout: 10_000 });
    await shotLightDark(win, "error-archived");
    await win.unroute(archivedMatch);
    await win.locator("[data-testid=archived-panel]").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(win.locator("[data-testid=archived-panel]")).toHaveCount(0);

    // ③ 待审批（历史是另一条 pathname，照常能读）
    const approvalsMatch = await failEndpoint(win, "/v1/approvals");
    await win.locator("[data-testid=open-approvals]").click();
    await expect(win.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=approvals-pending-error]")).toBeVisible({ timeout: 10_000 });
    await shotLightDark(win, "error-approvals");
    await win.unroute(approvalsMatch);
    await win.locator("[data-testid=approvals-panel]").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(win.locator("[data-testid=approvals-panel]")).toHaveCount(0);

    // ④ 对话区读历史（放最后：它会在消息流里留一块错误，前面几块要干净的主界面）
    await win.route(isMessagesUrl, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "INTERNAL", detail: "截图走查：读历史被故意打回 500。" }),
      }),
    );
    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new]").click();
    await expect(win.locator("[data-testid=chat-load-error]")).toBeVisible({ timeout: 15_000 });
    await expect(win.locator("[data-testid=chat-load-error]")).toContainText("没能读到这段对话");
    await shotLightDark(win, "error-chat");
    await win.unroute(isMessagesUrl);
  } finally {
    await session.close();
  }
});

/**
 * 关掉脚本的页面里取一个字符串值。
 *
 * Playwright 的 evaluate 往页面注入脚本，而这一页把脚本关了——所以断言只能走 CDP。
 * 参数类型写窄一点（只要能 send）：这里不需要完整的 CDPSession 表面。
 */
async function valueOverCdp(session: { send: (method: string, params?: object) => Promise<unknown> }, expression: string): Promise<string> {
  const result = await session.send("Runtime.evaluate", { expression, returnByValue: true });
  const value = (result as { result?: { value?: unknown } }).result?.value;
  return typeof value === "string" ? value : "";
}

/**
 * 首屏骨架（index.html 里那套静态骨架）。
 *
 * 它只在 React 第一次提交之前存在（本机几百毫秒），正常截图永远拍的是它被摘掉之后。
 * 做法：照主窗口的尺寸与地址再开一扇**关掉脚本**的窗口，加载同一份 index.html。
 * 拍到的就是用户在那几百毫秒里看到的东西，页面一个字都不用改——
 * 顺带也证明了 index.html 里那句"骨架不依赖任何脚本"是真话。
 */
test("截图：首屏骨架 @shot", async () => {
  test.setTimeout(120_000);
  const session = await launchShot("boot-skeleton", { HIBOT_MOCK_SCRIPT: "echo" });
  try {
    const { app } = session;
    const main = await app.evaluate(({ BrowserWindow }) => {
      const first = BrowserWindow.getAllWindows()[0];
      if (first === undefined) throw new Error("主窗口没找到");
      const [width, height] = first.getSize();
      return { width, height, url: first.webContents.getURL() };
    });

    const opened = app.waitForEvent("window");
    const probeId = await app.evaluate(
      ({ BrowserWindow }, view) => {
        const probe = new BrowserWindow({
          width: view.width,
          height: view.height,
          show: false,
          // 与 ui-prefs.ts 的 WINDOW_BACKGROUND.light 同值：这是骨架底下那一层
          backgroundColor: "#faf7f5",
          webPreferences: { javascript: false, contextIsolation: true, nodeIntegration: false },
        });
        void probe.loadURL(view.url);
        return probe.id;
      },
      main,
    );
    const skeleton = await opened;
    await skeleton.waitForLoadState("domcontentloaded");

    // 关掉脚本的页面里 Playwright 的注入脚本进不去，断言直接走 CDP
    const cdp = await app.context().newCDPSession(skeleton);
    expect(await valueOverCdp(cdp, "document.querySelector('.boot-skeleton__status')?.textContent ?? ''")).toContain(
      "正在打开 HiBot",
    );

    await skeleton.waitForTimeout(200);
    await skeleton.screenshot({ path: join(SHOT_DIR, "boot-skeleton-light.png") });
    const lightBg = await valueOverCdp(cdp, "getComputedStyle(document.documentElement).backgroundColor");

    /*
     * 这扇探针窗口没有 preload，拿不到主进程按 ui.json 解析好的 --hibot-theme，
     * 所以这一帧没有 data-theme 可用（见 index.html 的注释），骨架配色只跟
     * prefers-color-scheme 走；暗色那张必须把这个媒体特性翻过来。
     * 真窗口不是这样：preload 会在骨架出现前把 data-theme 落上，用户手选深色 + 系统浅色
     * 也不会闪浅灰；两条交叉组合见 e2e/skeleton-theme.spec.ts。
     * 用 CDP 的 Emulation 而不是 nativeTheme.themeSource：后者在从未显示过的窗口里
     * 不会触发重算，两次拍出来是同一张图（实测 sha256 一致），那是最坏的一种"通过"。
     */
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });
    await skeleton.waitForTimeout(300);
    const darkBg = await valueOverCdp(cdp, "getComputedStyle(document.documentElement).backgroundColor");
    expect(darkBg).not.toBe(lightBg);
    expect(darkBg).not.toBe("rgba(0, 0, 0, 0)");
    await skeleton.screenshot({ path: join(SHOT_DIR, "boot-skeleton-dark.png") });

    await app.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.fromId(id)?.destroy();
    }, probeId);
  } finally {
    await session.close();
  }
});
