import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 主题与主题色的真机验收（M2-HIB-101/102）。
 *
 * 单测能证明"读到什么值就算什么主题"，证明不了三件只有真窗口说了算的事：
 * 1. 深色是持久化的——关掉应用再开，用户不该重新选一次；
 * 2. 换主题色真的换了**计算样式**，而不只是 <html> 上多了个属性
 *    （属性对了但 CSS 没接上，界面看起来会一动不动）；
 * 3. "跟随系统"真的跟系统走——这条必须靠 emulateMedia 模拟系统偏好，
 *    单测里的 matchMedia 是我们自己造的假货。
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

async function launch(home: string) {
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

/** 外观区在设置弹层里：先开面板，等分段控件挂上来（面板是懒加载的） */
async function openAppearance(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await win.getByTestId("settings-nav-appearance").click();
  await expect(win.locator("[data-testid=theme-mode-dark]")).toBeVisible({ timeout: 15_000 });
}

const htmlTheme = (win: Page): Promise<string | null> =>
  win.evaluate(() => document.documentElement.getAttribute("data-theme"));

/** 取一个 CSS 变量的计算值：比读属性更接近"用户眼睛看到的东西" */
const cssVar = (win: Page, name: string): Promise<string> =>
  win.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

test("冷启动未预热命令面板时，Ctrl+Shift+P 仍切换主题", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-theme-cold-hotkey-"));
  try {
    const { app, win } = await launch(home);
    try {
      // 不打开命令面板、不触发任何预加载，直接验证首次快捷键。
      const before = await htmlTheme(win);
      await win.keyboard.press("Control+Shift+p");
      await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).not.toBe(before);
      await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("选深色：落到 <html>，重启应用后仍然是深色", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-theme-dark-"));
  try {
    {
      const { app, win } = await launch(home);
      try {
        await openAppearance(win);
        await win.locator("[data-testid=theme-mode-dark]").click();

        await expect(win.locator("[data-testid=theme-mode-dark]")).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).toBe("dark");
        // 内联 color-scheme 也写了：滚动条和原生控件靠它，不止是我们自己的 CSS
        expect(
          await win.evaluate(() => document.documentElement.style.getPropertyValue("color-scheme")),
        ).toBe("dark");
      } finally {
        await app.close();
      }
    }

    {
      // 同一个 HIBOT_HOME + user-data-dir：localStorage 还在
      const { app, win } = await launch(home);
      try {
        // 不用打开面板：偏好要在挂载前就生效，否则用户每次启动都先看见一屏浅色
        await expect.poll(() => htmlTheme(win), { timeout: 10_000 }).toBe("dark");
        await openAppearance(win);
        await expect(win.locator("[data-testid=theme-mode-dark]")).toHaveAttribute("aria-pressed", "true");
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("选主题色：--brand-600 与其实际去处（主按钮底色）都真的变了", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-theme-accent-"));
  try {
    const { app, win } = await launch(home);
    try {
      /*
       * 先把过渡关掉再断言颜色。
       *
       * `.btn` 上有 `transition: background`，而 headless Electron **不推进 CSS 过渡**
       * （仓库里踩过很多次：动画停在第一帧）。于是 `getComputedStyle().backgroundColor`
       * 会一直读到过渡的起点色——token 明明已经换蓝（实测那个按钮元素自身的
       * `--color-brand-solid` 就是 #2167ca），按钮底色却还是紫的。
       * 那不是配色没接上，是过渡没跑完。产品在真窗口里是正常的。
       */
      await win.addStyleTag({ content: "*,*::before,*::after{transition:none!important}" });
      await openAppearance(win);
      // 明暗交给显式选择：这台机器的系统偏好是深是浅不该影响这条用例
      await win.locator("[data-testid=theme-mode-light]").click();
      await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).toBe("light");

      /*
       * 先填一个合法网关：空表单时「保存」是禁用态，而禁用态走的是中性底
       * （不是品牌色）——那时候量按钮底色，量的其实是禁用样式，不是主题色。
       * 这条用例要验的是"实心主按钮跟着主题色走"，所以得让它是一个真的可点按钮。
       */
      await win.getByTestId("settings-nav-providers").click();
      await win.locator("[data-testid=settings-provider-name]").fill("配色验证");
      await win.locator("[data-testid=settings-baseurl]").fill("http://127.0.0.1:9/v1");
      await win.locator("[data-testid=settings-model]").fill("deepseek-v3.2");
      await win.locator("[data-testid=settings-apikey]").fill("sk-test-0000");
      await expect(win.locator("[data-testid=settings-save]")).toBeEnabled();

      // 默认是暖紫
      await expect.poll(() => cssVar(win, "--brand-600"), { timeout: 5_000 }).toBe("#6e56cf");
      const violetButton = await win
        .locator("[data-testid=settings-save]")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(violetButton).toBe("rgb(110, 86, 207)");

      await win.getByTestId("settings-nav-appearance").click();
      await win.locator("[data-testid=accent-blue]").click();
      await expect(win.locator("[data-testid=accent-blue]")).toHaveAttribute("aria-pressed", "true");
      await expect(win.locator("[data-testid=accent-violet]")).toHaveAttribute("aria-pressed", "false");

      // 1) token 本身变了
      await expect.poll(() => cssVar(win, "--brand-600"), { timeout: 5_000 }).toBe("#2167ca");
      await win.getByTestId("settings-nav-providers").click();
      // 2) 真的接上了：实心按钮的底色跟着换（--color-brand-solid → --brand-600）
      await expect
        .poll(
          async () =>
            await win.locator("[data-testid=settings-save]").evaluate((el) => getComputedStyle(el).backgroundColor),
          { timeout: 5_000 },
        )
        .toBe("rgb(33, 103, 202)");
      // 3) 焦点环也一样跟着走：它读的是 --color-focus-ring
      await expect.poll(() => cssVar(win, "--color-focus-ring"), { timeout: 5_000 }).toBe("#2167ca");

      // 换主题色不该顺手改明暗
      expect(await htmlTheme(win)).toBe("light");

      // 截图留给人工看配色（无头窗口里动画不推进，先关掉）
      await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
      await win.getByTestId("settings-nav-appearance").click();
      await win.screenshot({ path: resolve(__dirname, "../.tmp/theme-settings-accent.png") });
      await win.locator("[data-testid=theme-mode-dark]").click();
      await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).toBe("dark");
      await win.screenshot({ path: resolve(__dirname, "../.tmp/theme-settings-dark-blue.png") });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("跟随系统：系统切深色界面就变深，手选之后不再被系统抢走", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-theme-system-"));
  try {
    const { app, win } = await launch(home);
    try {
      // 默认就是「跟随系统」：开箱不写偏好，界面由系统偏好决定。
      // 先把模拟的系统偏好钉成浅色——开发机自己开着深色模式时，这个起点也必须确定。
      await win.emulateMedia({ colorScheme: "light" });
      await expect.poll(() => htmlTheme(win), { timeout: 10_000 }).toBe("light");
      await openAppearance(win);
      await expect(win.locator("[data-testid=theme-mode-system]")).toHaveAttribute("aria-pressed", "true");

      await win.emulateMedia({ colorScheme: "dark" });
      await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).toBe("dark");
      // 不只是属性：页面底色真的换成了暗色 token
      expect(
        await win.evaluate(() => getComputedStyle(document.body).backgroundColor),
      ).toBe("rgb(19, 14, 12)");

      await win.emulateMedia({ colorScheme: "light" });
      await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).toBe("light");

      // 手选深色之后，系统再变成浅色也不该把界面抢回去
      await win.locator("[data-testid=theme-mode-dark]").click();
      await expect.poll(() => htmlTheme(win), { timeout: 5_000 }).toBe("dark");
      await win.emulateMedia({ colorScheme: "light" });
      // 断言的是"什么都没发生"，只能等一小会儿再看：没有可轮询的条件
      await win.waitForTimeout(200);
      expect(await htmlTheme(win)).toBe("dark");
      await expect(win.locator("[data-testid=theme-mode-dark]")).toHaveAttribute("aria-pressed", "true");
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
