import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 命令面板（Ctrl+K）的真机验收。
 *
 * 面板的全部价值在"一按就出、打字就筛、回车就走"这三步的手感上——焦点在不在输入框、
 * 回车执行的是不是屏幕上选中那条、Esc 之后焦点回到哪，都只有真 Electron 说了算。
 * 排序口径本身在 lib/command-rank.spec.ts 里，这里不重复造数据。
 */
function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* Windows 上杀毒/索引服务可能还占着文件，交给系统清理 */
  }
}

async function openApp(): Promise<{
  app: ElectronApplication;
  win: Page;
  close(): Promise<void>;
}> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-command-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
    return {
      app,
      win,
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    cleanup(home);
    throw error;
  }
}

/** 焦点在哪个元素上：返回它的 data-testid 或标签名 */
async function focused(win: Page): Promise<string> {
  return await win.evaluate(() => {
    const el = document.activeElement;
    if (el === null) return "none";
    return el.getAttribute("data-testid") ?? el.tagName.toLowerCase();
  });
}

/** 打开面板（焦点先放进输入框里：Ctrl+K 在输入框内也必须生效） */
async function openPalette(win: Page): Promise<void> {
  await win.locator("[data-testid=composer]").click();
  await win.keyboard.press("Control+k");
  await expect(win.locator("[data-testid=command-palette]")).toBeVisible({ timeout: 10_000 });
  // 聚焦发生在挂载后的 effect 里，比"面板可见"晚一帧，所以等它而不是立刻断言
  await expect.poll(async () => await focused(win), { timeout: 5_000 }).toBe("command-input");
}

/** 当前选中的那条选项的文字 */
async function selectedText(win: Page): Promise<string> {
  return (await win.locator('[data-testid=command-option][aria-selected="true"]').innerText()).trim();
}

test("Ctrl+K 打开命令面板：六条动作 + 同事 + 对话入口，输入框有焦点并选中第一条", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);

    // 焦点必须真的在输入框里，否则用户按完 Ctrl+K 还要再 Tab 一次才能打字
    expect(await focused(win)).toBe("command-input");

    const palette = win.locator("[data-testid=command-palette]");
    for (const title of [
      "新建对话",
      "新建 Bot",
      "打开任务中心",
      "打开「需要你」",
      "打开设置",
      "快捷键速查",
    ]) {
      await expect(palette, title).toContainText(title);
    }
    // 跳到组里有默认那只同事，上下文组里有「对话」面板（原来 Ctrl+K 的能力）
    await expect(palette).toContainText("HiBot");
    await expect(palette).toContainText("打开「对话」面板");

    // 无障碍接线：对话框有名字，输入框是 combobox 且把选中项报给读屏
    await expect(palette).toHaveAttribute("role", "dialog");
    await expect(palette).toHaveAttribute("aria-modal", "true");
    await expect(palette).toHaveAttribute("aria-labelledby", "command-title");
    const input = win.locator("[data-testid=command-input]");
    await expect(input).toHaveAttribute("role", "combobox");
    await expect(input).toHaveAttribute("aria-expanded", "true");
    await expect(input).toHaveAttribute("aria-controls", "command-list");
    await expect(input).toHaveAttribute("aria-activedescendant", /command-option-/);

    // 列表默认选中第一条
    const first = win.locator("[data-testid=command-option]").first();
    await expect(first).toHaveAttribute("role", "option");
    await expect(first).toHaveAttribute("aria-selected", "true");
    await expect(first).toContainText("新建对话");

    // Esc 关掉，焦点还给打开它的那处（输入框），不要丢到 body 上。
    // 还焦点发生在卸载后的清理里，比 DOM 消失晚一帧，所以用 poll 等它
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(async () => await focused(win), { timeout: 5_000 }).toBe("composer");
  } finally {
    await session.close();
  }
});

test("打字就筛、回车就走：打「任务」回车打开任务中心", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);
    await win.keyboard.type("任务");
    await expect(win.locator("[data-testid=command-input]")).toHaveValue("任务");
    // 只有一个组标题留在屏幕上时也不能乱：用得上的是第一条
    await expect(win.locator("[data-testid=command-option]").first()).toContainText("打开任务中心");

    await win.keyboard.press("Enter");
    await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0, { timeout: 10_000 });
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.close();
  }
});

test("关键词也命中：打「审批」能到「需要你」，回车真的打开它", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);
    // 「审批」不在任何动作标题里，只写在「需要你」的关键词上
    await win.keyboard.type("审批");
    const options = win.locator("[data-testid=command-option]");
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText("打开「需要你」");

    await win.keyboard.press("Enter");
    await expect(win.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await session.close();
  }
});

test("↑↓ 循环移动、选中项与 aria-selected 同步，回车执行的是屏幕上那条", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);

    // 从第一条按 ↑ 要绕到最后一条（列表是循环的，不是撞死在南墙上）
    await win.keyboard.press("ArrowUp");
    const last = win.locator("[data-testid=command-option]").last();
    await expect(last).toHaveAttribute("aria-selected", "true");

    // 打字会重新从第一条开始选：不然用户打完字回车，跑的是一条屏外的旧选择
    await win.keyboard.type("新建");
    const options = win.locator("[data-testid=command-option]");
    await expect(options).toHaveCount(2);
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    expect(await selectedText(win)).toContain("新建对话");

    await win.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    expect(await selectedText(win)).toContain("新建 Bot");

    // 回车执行的是第二条（聚焦的是「新建 Bot」，不是第一条）
    await win.keyboard.press("Enter");
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.close();
  }
});

test("搜不到时说人话，回车什么也不做（不会执行一个看不见的动作）", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);
    await win.keyboard.type("zzzz");
    await expect(win.locator("[data-testid=command-empty]")).toHaveText("没有匹配的动作");
    await expect(win.locator("[data-testid=command-list]")).toHaveCount(0);

    await win.keyboard.press("Enter");
    // 面板还在，什么都没发生
    await expect(win.locator("[data-testid=command-palette]")).toBeVisible();
    await expect(win.locator("[data-testid=command-input]")).toHaveValue("zzzz");
  } finally {
    await session.close();
  }
});

test("Tab 不会把焦点带出面板", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);
    for (let i = 0; i < 3; i += 1) {
      await win.keyboard.press("Tab");
      expect(await focused(win), `第 ${i + 1} 次 Tab`).toBe("command-input");
    }
    for (let i = 0; i < 3; i += 1) {
      await win.keyboard.press("Shift+Tab");
      expect(await focused(win), `第 ${i + 1} 次 Shift+Tab`).toBe("command-input");
    }
  } finally {
    await session.close();
  }
});

test("从命令面板进「对话」面板并定位到搜索框（原 Ctrl+K 的能力没有丢）", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);
    // 「消息」只出现在这条动作的关键词里：搜消息是 Ctrl+K 以前做的事
    await win.keyboard.type("消息");
    await expect(win.locator("[data-testid=command-option]").first()).toContainText("打开「对话」面板");

    await win.keyboard.press("Enter");
    await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible({ timeout: 10_000 });
    expect(await focused(win)).toBe("session-search");
  } finally {
    await session.close();
  }
});

test("全局快捷键：Ctrl+, 与 Ctrl+1~4 各自直达对应面板", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").click();

    const panels: { keys: string; panel: string }[] = [
      { keys: "Control+1", panel: "sessions-panel" },
      { keys: "Control+2", panel: "jobs-panel" },
      { keys: "Control+3", panel: "approvals-panel" },
      { keys: "Control+4", panel: "settings-panel" },
      // 逗号键和 Ctrl+4 是同一件事，两条路都得能走
      { keys: "Control+,", panel: "settings-panel" },
    ];
    for (const { keys, panel } of panels) {
      await win.keyboard.press(keys);
      await expect(win.locator(`[data-testid=${panel}]`), keys).toBeVisible({ timeout: 10_000 });
      await win.keyboard.press("Escape");
      await expect(win.locator(`[data-testid=${panel}]`), keys).toHaveCount(0, { timeout: 10_000 });
    }
  } finally {
    await session.close();
  }
});

test("Ctrl+N 新建一个对话：正文换成了空的新会话", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("先留一句话，等会儿要确认它没了");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator(".thread")).toContainText("先留一句话", { timeout: 20_000 });

    await win.keyboard.press("Control+n");
    // 新会话是空的：整条消息列从此不渲染，旧那句话不能跟着留在屏幕上
    await expect(win.locator(".thread")).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
  } finally {
    await session.close();
  }
});

test("面板开着时 Ctrl+K 关掉它；别的面板开着时 Ctrl+K 不叠一层", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await openPalette(win);
    // 焦点就在面板输入框里，Ctrl+K 依然要能被接住
    await win.keyboard.press("Control+k");
    await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0, { timeout: 10_000 });

    // 设置开着时再按 Ctrl+K：一次只开一层，否则 Esc 会一次关掉两层
    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 10_000 });
    await win.keyboard.press("Control+k");
    await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0);
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    // Esc 只关掉设置这一层
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await session.close();
  }
});
