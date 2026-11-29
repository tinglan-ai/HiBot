import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 自定义快捷键的真机验收（HIB-132/134）。
 *
 * 三件事只有在真 Electron 里才说得清：
 * 1. "改了键之后旧键真的不再响应"——这取决于 document / window 上几个监听器的先后；
 * 2. "冲突时不静默失败"——录制期间按 Ctrl+K 必须先被录入器吃掉，而不是把命令面板打开，
 *    否则用户根本录不到这个组合，也永远看不到冲突提示；
 * 3. "重启之后还在"——localStorage 的写入时机与首帧读取只有真进程能验。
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

async function launchApp(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
  return { app, win };
}

/** 从主界面进到改键界面：Ctrl+/ 打开速查表 →「自定义快捷键」 */
async function openKeymapSettings(win: Page): Promise<void> {
  await win.locator("[data-testid=composer]").click();
  await win.keyboard.press("Control+/");
  await expect(win.locator("[data-testid=keymap-overlay]")).toBeVisible({ timeout: 10_000 });
  await win.locator("[data-testid=keymap-customize]").click();
  await expect(win.locator("[data-testid=keymap-settings]")).toBeVisible({ timeout: 10_000 });
}

/** 偏好真的落到 DOM 上了没有：跨窗口同步看的是属性，不是只有存储里那一条记录 */
const themeOf = (page: Page): Promise<string | undefined> =>
  page.evaluate(() => document.documentElement.dataset["theme"]);
const motionOf = (page: Page): Promise<string> =>
  page.evaluate(() => document.documentElement.dataset["motion"] ?? "");

/** 焦点是否还在改键弹层里（Tab 不该跑到遮罩后面） */
async function focusInsideSettings(win: Page): Promise<boolean> {
  return await win.evaluate(() => {
    const dialog = document.querySelector("[data-testid=keymap-settings]");
    return dialog !== null && document.activeElement !== null && dialog.contains(document.activeElement);
  });
}

test("把「打开设置」改成 Alt+,：旧键立刻失灵、新键生效，速查表与命令面板的键帽跟着变", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keymap-custom-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      await openKeymapSettings(win);
      await expect(win.locator("[data-testid=keymap-key-open-settings]")).toHaveText("Ctrl+,");

      /*
       * 外壳接管的 Ctrl+Shift+N（preload 里挂的）也登记在册：
       * 速查表存在的意义是"我把键都忘了"，漏掉一条真能按的键等于告诉用户它不存在。
       * 它在渲染器里改不动，所以这一行必须只读，并且说清为什么。
       */
      await expect(win.locator("[data-testid=keymap-row-new-window]")).toContainText("开一扇新窗口");
      await expect(win.locator("[data-testid=keymap-key-new-window]")).toHaveText("Ctrl+Shift+N");
      await expect(win.locator("[data-testid=keymap-fixed-new-window]")).toContainText("由外壳");
      await expect(win.locator("[data-testid=keymap-edit-new-window]")).toHaveCount(0);

      // 键盘可达：连按 Tab 不会跑出弹层（每一行的按钮都在焦点顺序里）
      for (let i = 0; i < 6; i += 1) {
        await win.keyboard.press("Tab");
        expect(await focusInsideSettings(win), `第 ${i + 1} 次 Tab`).toBe(true);
      }

      // 点「改」进入"按下新键"状态
      await win.locator("[data-testid=keymap-edit-open-settings]").click();
      const recording = win.locator("[data-testid=keymap-recording-open-settings]");
      await expect(recording).toBeVisible({ timeout: 10_000 });
      // 录制中的提示是实线品牌描边 + role=status：它表示"正在等你按"，不是一个已经成立的键帽。
      // UI v2 起不再用虚线（虚线在商业界面里读起来像未完成的占位）。
      const recordingSkin = await recording.evaluate((el) => ({
        border: getComputedStyle(el).borderTopStyle,
        role: el.getAttribute("role"),
      }));
      expect(recordingSkin.border).toBe("solid");
      expect(recordingSkin.role).toBe("status");

      // 真的按一遍（不是填输入框）：Alt+,
      await win.keyboard.press("Alt+Comma");
      await expect(win.locator("[data-testid=keymap-key-open-settings]")).toHaveText("Alt+,");
      await expect(recording).toHaveCount(0);

      // 回速查表：全局组写的是新键（表跟着注册表走，不再是一张写死的清单）
      await win.locator("[data-testid=keymap-settings-back]").click();
      const overlay = win.locator("[data-testid=keymap-overlay]");
      await expect(overlay).toBeVisible({ timeout: 10_000 });
      await expect(overlay).toContainText("Alt+,");
      await expect(overlay).not.toContainText("Ctrl+,");
      // 全局组里也能看见外壳接管的那条（速查表与注册表是同一份真相）
      await expect(overlay).toContainText("开一扇新窗口");
      await expect(overlay).toContainText("Ctrl+Shift+N");
      await win.keyboard.press("Escape");
      await expect(overlay).toHaveCount(0, { timeout: 10_000 });

      // 旧键不再打开设置：按下去什么都不该发生
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+Comma");
      await win.waitForTimeout(400);
      await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0);

      // 新键能打开
      await win.keyboard.press("Alt+Comma");
      await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 10_000 });
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

      // 命令面板右侧的键帽也读注册表：面板上写着的键必须就是真能按的那颗
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+k");
      const palette = win.locator("[data-testid=command-palette]");
      await expect(palette).toBeVisible({ timeout: 10_000 });
      await expect(palette).toContainText("Alt+,");
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("改成 Ctrl+K 会被拒绝：那一行下面说清被谁占用，键保持原样，录制期间也不会弹出命令面板", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keymap-conflict-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      await openKeymapSettings(win);
      await win.locator("[data-testid=keymap-edit-new-session]").click();
      await expect(win.locator("[data-testid=keymap-recording-new-session]")).toBeVisible({ timeout: 10_000 });

      // Ctrl+K 本来就属于「打开命令面板」：录入器挂在 window 捕获阶段，先于命令面板的 document 监听，
      // 所以这一下被录进来了，命令面板不该弹出
      await win.keyboard.press("Control+k");
      await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0);

      const error = win.locator("[data-testid=keymap-error-new-session]");
      await expect(error).toBeVisible({ timeout: 10_000 });
      // 读屏也要播报："没有改成"这件事不能只靠颜色表达
      await expect(error).toHaveAttribute("role", "alert");
      await expect(error).toContainText("Ctrl+K");
      await expect(error).toContainText("打开命令面板");

      // 键保持原样，录制结束
      await expect(win.locator("[data-testid=keymap-key-new-session]")).toHaveText("Ctrl+N");
      await expect(win.locator("[data-testid=keymap-recording-new-session]")).toHaveCount(0);

      // 红字确实在那一行**下面**，而不是漂到别处
      const rowBox = await win.locator("[data-testid=keymap-row-new-session] > .keymap__row").boundingBox();
      const errorBox = await error.boundingBox();
      expect(rowBox).not.toBeNull();
      expect(errorBox).not.toBeNull();
      if (rowBox !== null && errorBox !== null) {
        expect(errorBox.y).toBeGreaterThanOrEqual(rowBox.y + rowBox.height - 1);
      }

      // 原本那条命令没被改坏：关掉弹层之后 Ctrl+K 照旧打开命令面板
      await win.locator("[data-testid=keymap-settings-back]").click();
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=keymap-overlay]")).toHaveCount(0, { timeout: 10_000 });
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+k");
      await expect(win.locator("[data-testid=command-palette]")).toBeVisible({ timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("自定义键写进 localStorage：重启应用之后仍然生效，「全部恢复默认」能真的复原", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keymap-persist-"));
  try {
    const first = await launchApp(home);
    try {
      await openKeymapSettings(first.win);
      await first.win.locator("[data-testid=keymap-edit-open-settings]").click();
      await first.win.keyboard.press("Alt+Comma");
      await expect(first.win.locator("[data-testid=keymap-key-open-settings]")).toHaveText("Alt+,");
    } finally {
      await first.app.close();
    }

    // 同一个 HIBOT_HOME 重启：偏好落在 localStorage 里，必须还在
    const second = await launchApp(home);
    try {
      const { win } = second;
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Alt+Comma");
      await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 10_000 });
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

      // 速查表与改键界面里也都是新键
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+/");
      await expect(win.locator("[data-testid=keymap-overlay]")).toContainText("Alt+,");
      await win.locator("[data-testid=keymap-customize]").click();
      await expect(win.locator("[data-testid=keymap-key-open-settings]")).toHaveText("Alt+,");

      // 全部恢复默认：键回到出厂值，新键立刻不再响应
      await win.locator("[data-testid=keymap-reset-all]").click();
      await expect(win.locator("[data-testid=keymap-key-open-settings]")).toHaveText("Ctrl+,");
      await win.locator("[data-testid=keymap-settings-back]").click();
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=keymap-overlay]")).toHaveCount(0, { timeout: 10_000 });

      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Alt+Comma");
      await win.waitForTimeout(400);
      await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0);
      await win.keyboard.press("Control+Comma");
      await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 10_000 });
    } finally {
      await second.app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("偏好跨窗口实时生效：主题 / 减少动效 / 快捷键改在一扇，另一扇不用重载就跟上", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keymap-sync-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      /*
       * 第二扇窗口用真按键开出来（Ctrl+Shift+N 是 preload 捕获后请主进程建的）：
       * 这条也顺带证明注册表里加了这条命令之后，那颗键没有被渲染器抢走或吃掉。
       */
      const created = app.waitForEvent("window");
      await win.keyboard.press("Control+Shift+N");
      const winB = await created;
      await winB.waitForLoadState("domcontentloaded");
      await expect(winB.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
      await expect(winB.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
      // 只多出一扇：注册表里登记这条命令不该让渲染器再开一次窗（一次按键两件事）
      await expect.poll(() => app.windows().length, { timeout: 10_000 }).toBe(2);

      // 1) 主题快捷键由懒加载的命令面板宿主管理，先加载它再验证跨窗口 storage 同步。
      const themeBefore = await themeOf(win);
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+K");
      await expect(win.locator("[data-testid=command-palette]")).toBeVisible({ timeout: 10_000 });
      await win.keyboard.press("Control+Shift+P");
      await expect.poll(() => themeOf(win)).not.toBe(themeBefore);
      const themeAfter = await themeOf(win);
      await expect.poll(() => themeOf(winB), { timeout: 10_000 }).toBe(themeAfter);
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0, { timeout: 10_000 });

      // 2) 减少动效：A 里勾上，B 的 <html data-motion> 跟着出现
      await win.locator("[data-testid=open-settings]").click();
      await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 15_000 });
      await win.getByTestId("settings-nav-appearance").click();
      await win.locator("[data-testid=settings-reduced-motion]").click();
      await expect.poll(() => motionOf(win)).toBe("reduced");
      await expect.poll(() => motionOf(winB), { timeout: 10_000 }).toBe("reduced");
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

      // 3) 快捷键：A 里把「打开设置」改成 Alt+,，B 的速查表写的就是新键
      await openKeymapSettings(win);
      await win.locator("[data-testid=keymap-edit-open-settings]").click();
      await win.keyboard.press("Alt+Comma");
      await expect(win.locator("[data-testid=keymap-key-open-settings]")).toHaveText("Alt+,");

      await winB.locator("[data-testid=composer]").click();
      await winB.keyboard.press("Control+/");
      await expect(winB.locator("[data-testid=keymap-overlay]")).toBeVisible({ timeout: 10_000 });
      await expect(winB.locator("[data-testid=keymap-overlay]")).toContainText("Alt+,");
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

