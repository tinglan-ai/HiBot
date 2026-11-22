import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 首启主题的真机验收（ui.json 三态）。
 *
 * 单测能证明 readUiFile 怎么解析，但证明不了三件只有真进程说了算的事：
 * 1. 空 ui.json + 系统深色时，窗口在 CSS 落地前就是深色底，首帧 <html> 也已经是 dark；
 * 2. 旧 ui.json 显式浅色时，系统深色不能把它抢走；
 * 3. Playwright 自己默认把 prefers-color-scheme 模拟成 light，会遮住 nativeTheme 的答案——
 *    这里必须显式 colorScheme: null 才能测到真实的系统深色。
 */

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    // Windows 上退出后可能还被占用，交给系统清理
  }
}

/**
 * 启一个真实 Electron 窗口。
 *
 * colorScheme 默认传 null：Playwright 的 electron.launch 默认值不是"跟随系统"而是
 * "light"（见 playwright-core 类型：colorScheme 默认 'light'），它会在渲染进程里模拟
 * prefers-color-scheme: light，导致 nativeTheme.shouldUseDarkColors 已经是 true，
 * 页面的 matchMedia 却还是 false。只有 null 才是"不注入模拟，跟系统/主进程走"。
 */
async function launch(
  home: string,
  extraArgs: readonly string[] = [],
  colorScheme: "light" | "dark" | null = null,
): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: [...electronArgs(home), ...extraArgs],
    colorScheme,
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/** getBackgroundColor 可能带 alpha（#130e0cff），只比 RGB 部分 */
function rgb(value: string | undefined): string {
  return (value ?? "").toLowerCase().slice(0, 7);
}

/** 主窗口的底色：这是窗口在 CSS 落地之前画的那一层，白闪就是它 */
function backgroundColor(app: ElectronApplication): Promise<string | undefined> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBackgroundColor());
}

const htmlTheme = (win: Page): Promise<string | null> =>
  win.evaluate(() => document.documentElement.getAttribute("data-theme"));

test("空 ui.json + 强制深色系统：窗口底色与首帧主题都是深色", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-theme-first-"));
  try {
    // 真正的首启：ui.json 还不存在，主题只能由"默认 system + 系统深色"解析出来
    expect(existsSync(join(home, "ui.json"))).toBe(false);

    const { app, win } = await launch(home, ["--force-dark-mode"]);
    try {
      // 先证明这一轮的系统偏好确实是深色，否则下面是普通的浅色启动，什么都没验到
      expect(await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors)).toBe(true);
      expect(rgb(await backgroundColor(app))).toBe("#130e0c");
      // preload 在首帧前写入 data-theme；React 挂载后 initTheme 也不该把它改回浅色
      await expect.poll(() => htmlTheme(win), { timeout: 10_000 }).toBe("dark");
      // 属性对了还不够：CSS 真的接上了深色 token，用户看到的不是一块浅色
      expect(await win.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(19, 14, 12)");
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("旧 ui.json 显式浅色：系统强制深色也保持浅色", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-theme-legacy-"));
  try {
    /*
     * "旧用户"是两份状态都写着 light：ui.json 管窗口底色与 preload，localStorage
     * 管渲染器的实际主题（lib/theme.ts）。只在全新 profile 里写 ui.json 的话，
     * 渲染器没有任何主题偏好，会跟随系统变深——那不是旧用户的现场，也测不到
     * "显式浅色不被系统深色抢走"这条回归。这里先用一次真实启动把 localStorage
     * 预置成旧用户的样子，再按卡片要求把 ui.json 重写成启动前的那份。
     */
    const seed = await launch(home, [], "light");
    try {
      await seed.win.evaluate(() => localStorage.setItem("hibot.theme", "light"));
    } finally {
      await seed.app.close();
    }
    writeFileSync(
      join(home, "ui.json"),
      JSON.stringify({ theme: "light", closeToTray: true, rememberWindow: true }),
      "utf8",
    );

    const { app, win } = await launch(home, ["--force-dark-mode"]);
    try {
      // 系统侧确实是深色：否则这条用例退化成普通浅色启动
      expect(await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors)).toBe(true);
      expect(rgb(await backgroundColor(app))).toBe("#faf7f5");
      await expect.poll(() => htmlTheme(win), { timeout: 10_000 }).toBe("light");
      expect(await win.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(250, 247, 245)");
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
