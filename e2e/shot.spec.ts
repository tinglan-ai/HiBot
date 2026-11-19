import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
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
    await win.locator("[data-testid=accent-teal]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/settings-appearance.png") });

    // 「系统」区（托盘 / 自启 / 窗口记忆）：滚到底才看得到，浅色先拍一张
    await win.locator("[data-testid=settings-close-tray]").scrollIntoViewIfNeeded();
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/settings-system.png") });

    // 换主题色 + 换深色，看一眼"同一块界面在另一套色下的分量"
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
