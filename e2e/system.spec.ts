import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 常驻与系统集成的真机验收（HIB-144/145）。
 *
 * 托盘图标本身在无头环境里验不了（没有系统托盘、也不该在测试机上堆图标），
 * 所以这里只验"即使常驻，退出路径也不会被卡住"以及三件只有真进程说了算的事：
 * 1. 关闭窗口的行为是落盘的——重启之后还是用户选的那个；
 * 2. 窗口尺寸/位置会被记住——这是 P-01（应用在跑、窗口在屏幕外）的防线；
 * 3. 深色主题下冷启动的窗口底色是深的——上一轮记下的"白闪"缺陷；
 * 4. app.close() 之后进程真的退出——托盘常驻最坏的后果是把自动化/退出一起挂死。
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

async function launch(home: string): Promise<{ app: ElectronApplication; win: Page }> {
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

/** 直接读落盘的那份偏好：界面显示正确但没写进磁盘，重启就会打回原样 */
function readUiJson(home: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(home, "ui.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 打开设置并等「系统」区拿到偏好（读到之前开关是禁用的） */
async function openSystem(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await win.getByTestId("settings-nav-system").click();
  await expect(win.locator("[data-testid=settings-system]")).toBeVisible({ timeout: 15_000 });
  await expect(win.locator("[data-testid=settings-autostart]")).toBeEnabled({ timeout: 10_000 });
}

/** getBackgroundColor 可能带 alpha（#130e0cff），只比 RGB 部分 */
function rgb(value: string | undefined): string {
  return (value ?? "").toLowerCase().slice(0, 7);
}

/** 主窗口的底色：这是窗口在 CSS 落地之前画的那一层，白闪就是它 */
function backgroundColor(app: ElectronApplication): Promise<string | undefined> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBackgroundColor());
}

/** 窗口矩形（主进程里取），null = 窗口已经不在了 */
async function windowBounds(app: ElectronApplication): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return win === undefined ? null : win.getNormalBounds();
  });
}

test("关闭窗口的行为改完立刻落盘，重启后还是这个值", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-system-close-"));
  try {
    {
      const { app, win } = await launch(home);
      try {
        await openSystem(win);
        // 默认收进托盘：这是"开着不关"的应用该有的默认值
        await expect(win.locator("[data-testid=settings-close-tray]")).toHaveAttribute("aria-pressed", "true");
        await expect(win.locator("[data-testid=settings-system]")).toContainText("留在托盘");

        await win.locator("[data-testid=settings-close-quit]").click();
        await expect(win.locator("[data-testid=settings-close-quit]")).toHaveAttribute("aria-pressed", "true");
        // 说明文字跟着变：开关动了但提示还写着"留在托盘"就是在骗人
        await expect(win.locator("[data-testid=settings-system]")).toContainText("正在跑的回合会中断");
        // 真的写进了 ui.json，而不是只改了这个组件里的 state
        await expect.poll(() => readUiJson(home).closeToTray, { timeout: 5_000 }).toBe(false);
      } finally {
        await app.close();
      }
    }

    {
      const { app, win } = await launch(home);
      try {
        await openSystem(win);
        await expect(win.locator("[data-testid=settings-close-quit]")).toHaveAttribute("aria-pressed", "true");
        await expect(win.locator("[data-testid=settings-close-tray]")).toHaveAttribute("aria-pressed", "false");
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("resize 到 1000×700 后重启，窗口尺寸与位置都恢复（±2px）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-system-window-"));
  try {
    let expectedWidth = 1000;
    let expectedHeight = 700;
    let workArea = { x: 0, y: 0, width: 1920, height: 1040 };

    {
      const { app } = await launch(home);
      try {
        // 工作区比 1000×700 还小（远程桌面、缩放拉满）时恢复会被压到工作区，按同一规则算期望值
        workArea = await app.evaluate(({ screen }) => {
          const area = screen.getPrimaryDisplay().workArea;
          return { x: area.x, y: area.y, width: area.width, height: area.height };
        });
        expectedWidth = Math.min(1000, workArea.width);
        expectedHeight = Math.min(700, workArea.height);

        await app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows()[0]?.setBounds({ x: 50, y: 50, width: 1000, height: 700 });
        });
        await expect.poll(async () => (await windowBounds(app))?.width, { timeout: 5_000 }).toBe(expectedWidth);
      } finally {
        await app.close();
      }
    }

    {
      const { app } = await launch(home);
      try {
        const bounds = await windowBounds(app);
        expect(bounds).not.toBeNull();
        if (bounds === null) return;
        expect(Math.abs(bounds.width - expectedWidth)).toBeLessThanOrEqual(2);
        expect(Math.abs(bounds.height - expectedHeight)).toBeLessThanOrEqual(2);
        // 比"尺寸对"更要紧的是"看得见"：记忆的坐标落在已拔掉的副屏上时不能把窗口丢在屏幕外（P-01）
        expect(bounds.x).toBeGreaterThanOrEqual(workArea.x - 2);
        expect(bounds.y).toBeGreaterThanOrEqual(workArea.y - 2);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.x + workArea.width + 2);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.y + workArea.height + 2);
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("深色主题下冷启动的窗口底色是深的：不再白闪", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-system-bg-"));
  try {
    {
      const { app, win } = await launch(home);
      try {
        // 首启是浅色（ui.json 还不存在）：底色跟着 --color-bg 的浅色值走
        expect(rgb(await backgroundColor(app))).toBe("#faf7f5");

        await win.locator("[data-testid=open-settings]").click();
        await win.getByTestId("settings-nav-appearance").click();
        await expect(win.locator("[data-testid=theme-mode-dark]")).toBeVisible({ timeout: 15_000 });
        await win.locator("[data-testid=theme-mode-dark]").click();
        // 渲染器把主题写进 ui.json，主进程下次建窗口时用它定底色
        await expect.poll(() => readUiJson(home).theme, { timeout: 5_000 }).toBe("dark");
      } finally {
        await app.close();
      }
    }

    {
      const { app } = await launch(home);
      try {
        expect(rgb(await backgroundColor(app))).toBe("#130e0c");
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("记忆的坐标落在已拔掉的副屏上：回主屏居中，不会开出屏幕外（P-01）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-system-offscreen-"));
  try {
    // 模拟"上次记在一块 9000,9000 的副屏上，这次那块屏没了"：直接写落盘的那份状态
    writeFileSync(
      join(home, "ui.json"),
      JSON.stringify({ closeToTray: true, rememberWindow: true, window: { x: 9000, y: 9000, width: 1000, height: 700, maximized: false } }),
    );

    const { app } = await launch(home);
    try {
      const workArea = await app.evaluate(({ screen }) => {
        const area = screen.getPrimaryDisplay().workArea;
        return { x: area.x, y: area.y, width: area.width, height: area.height };
      });
      const bounds = await windowBounds(app);
      expect(bounds).not.toBeNull();
      if (bounds === null) return;
      // 窗口必须整块落在主屏里：P-01 的现场就是"进程在跑、用户看不见窗口"
      expect(bounds.x).toBeGreaterThanOrEqual(workArea.x - 2);
      expect(bounds.y).toBeGreaterThanOrEqual(workArea.y - 2);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.x + workArea.width + 2);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.y + workArea.height + 2);
      // 尺寸是记忆里的那个（没有因为坐标不对就一起丢掉）
      expect(Math.abs(bounds.width - Math.min(1000, workArea.width))).toBeLessThanOrEqual(2);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("托盘的「新建对话」把光标放进输入框（不需要渲染器新协议）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-system-newchat-"));
  const { app, win } = await launch(home);
  try {
    // 会话还在加载时输入框是 disabled 的，那时候 focus() 不会生效（是一次真实的时序，不是 flaky）
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
    // 先把焦点挪开，否则"一开始就在输入框里"会让这条测试白过
    const opener = win.locator("[data-testid=open-settings]");
    await opener.focus();
    await expect.poll(() => win.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("open-settings");

    // 托盘菜单项做的就是这一件事：把窗口拎到眼前，再发这条消息（无头环境没有托盘，直接发同一条）
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send("hibot:focus-composer");
    });
    await expect.poll(() => win.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("composer");
  } finally {
    await app.close();
    cleanup(home);
  }
});

test("常驻不挟持退出：app.close() 之后进程真的退出（默认就是收进托盘）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-system-quit-"));
  const { app, win } = await launch(home);
  const pid = app.process().pid;
  /** 进程还在不在。close 只关掉 Playwright 的通道，pid 还在就等于退出被挂住了 */
  const alive = (): boolean => {
    if (pid === undefined) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    // 先确认这一轮跑的确实是"点 × 收进托盘"的默认配置：否则这条测试等于什么都没验
    await openSystem(win);
    await expect(win.locator("[data-testid=settings-close-tray]")).toHaveAttribute("aria-pressed", "true");
  } finally {
    // 若 close 处理器把退出也拦成 hide，这一句会一直等到超时——那正是它要抓的 bug
    const startedAt = Date.now();
    await app.close();
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    await expect.poll(alive, { timeout: 10_000 }).toBe(false);
    cleanup(home);
  }
});
