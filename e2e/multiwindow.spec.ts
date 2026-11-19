import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 多窗口（ADR-0012）的真机验收。
 *
 * 四条用例各守一件只有真进程才说得清的事：
 * 1. Ctrl+Shift+N 真的开出第二扇窗口（preload 捕获 → IPC → 主进程 new BrowserWindow），
 *    并且两扇窗口读到的都是自己那份 DOM；
 * 2. 两扇窗口各选各的 Bot：顶栏、对话、窗口标题互不影响——多窗口的价值全在这条上，
 *    共享一份渲染器状态的话两扇窗口会同步切换，看起来就像"开重了"；
 * 3. 关掉一扇不影响另一扇，且 app.close() 仍然真的退出进程（托盘不挟持退出）；
 * 4. 布局记忆按槽位落到 ui.json：新窗口是主窗口的 +32 级联，重启后第一扇回到原位。
 *    这条是接线检查——window-state.ts 的单测只管"算法"，管不到 createWindow 有没有用它。
 *
 * 无头模式（HIBOT_HEADLESS=1）下窗口不显示也不拦关窗，但页面照常渲染、矩形照常存在，
 * 所以四条都能在 headless 里验；托盘图标不会被创建（那是无头模式的既定行为）。
 */

/** 截图放 .tmp/（已 gitignore），文件名带支线前缀，别和别的 spec 撞 */
const SHOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../.tmp");

/** headless 里 CSS 动画停在第一帧，截图前先关掉（截出来才是终态） */
async function freezeAnimations(win: Page): Promise<void> {
  await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
}

interface Launched {
  app: ElectronApplication;
  win: Page;
  close(): Promise<void>;
}

/** 起一次应用。不删数据目录：布局记忆用例要用同一个 home 重启两次 */
async function launch(home: string): Promise<Launched> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  let closed = false;
  const close = async (): Promise<void> => {
    // 幂等：第 3 条用例把 app.close() 本身当断言，会在 finally 里再调一次
    if (closed) return;
    closed = true;
    await app.close().catch(() => undefined);
  };

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return { app, win, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function openApp(): Promise<Launched> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-multiwindow-"));
  try {
    const session = await launch(home);
    return {
      ...session,
      close: async () => {
        await session.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
    throw error;
  }
}

/**
 * 用真按键开第二扇窗口。
 *
 * 必须走键盘而不是直接给主进程发 IPC：Ctrl+Shift+N 是先由 preload 捕获再请主进程开窗的，
 * 直接调主进程会绕开"这颗键到底有没有被捕获"这一层，而那正是最容易坏的一环
 * （比如被输入框 stopPropagation 吃掉、或者修饰键判错平台）。
 */
async function openSecondWindow(app: ElectronApplication, from: Page): Promise<Page> {
  const created = app.waitForEvent("window");
  await from.keyboard.press("Control+Shift+N");
  const win = await created;
  await win.waitForLoadState("domcontentloaded");
  return win;
}

/** 这扇页面的窗口编号（preload 同步问主进程要的，写在根元素上） */
async function windowIdOf(win: Page): Promise<number> {
  const raw = await win.locator(".shell").getAttribute("data-window-id");
  const id = Number(raw);
  if (raw === null || !Number.isInteger(id)) throw new Error(`这扇页面没有 data-window-id（${String(raw)}）`);
  return id;
}

/** 按窗口编号取它的矩形。不用 getAllWindows() 的顺序：那个顺序没有承诺 */
async function boundsOf(app: ElectronApplication, id: number): Promise<{ x: number; y: number; width: number; height: number }> {
  return app.evaluate(({ BrowserWindow }, windowId) => {
    const win = BrowserWindow.fromId(windowId);
    if (win === null) throw new Error("窗口已经不在了");
    return win.getNormalBounds();
  }, id);
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

test("Ctrl+Shift+N 开出第二扇窗口，两扇窗口各有自己的 DOM", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;
    expect(app.windows()).toHaveLength(1);

    const winB = await openSecondWindow(app, win);
    // 第二扇窗口是完整的一份界面（连得上宿主、Bot 列表在），不是一张空壳
    await expect(winB.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(winB.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => app.windows().length, { timeout: 10_000 }).toBe(2);

    // 两扇窗口的编号必须不同：相同就说明 data-window-id 根本没接上主进程
    expect(await windowIdOf(win)).not.toBe(await windowIdOf(winB));

    // 各自读自己那份 DOM：输入框都在，而且不是同一份文档
    await expect(win.locator("[data-testid=composer]")).toBeVisible();
    await expect(winB.locator("[data-testid=composer]")).toBeVisible();
    expect(await win.locator(".shell").evaluate((node) => node.isConnected)).toBe(true);

    await freezeAnimations(winB);
    await winB.screenshot({ path: join(SHOT_DIR, "multiwindow-second.png") });
  } finally {
    await session.close();
  }
});

test("两扇窗口各选各的 Bot：顶栏、对话与窗口标题互不串台", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;

    // 窗口 A：新建「小周」，它自动成为 A 的当前 Bot（新建 Bot 的语义，见 e2e/bots.spec.ts）
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 20_000 });
    // 窗口标题跟着当前 Bot 变：任务栏与 Alt+Tab 里靠它分清两扇窗口
    await expect.poll(() => win.title()).toBe("小周 · HiBot");

    // 窗口 B：渲染器状态是独立的一份，当前 Bot 还是默认的 HiBot
    const winB = await openSecondWindow(app, win);
    await expect(winB.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    await expect(winB.locator("[data-testid=current-bot]")).toContainText("HiBot", { timeout: 20_000 });
    await winB.locator("[data-testid=bot-item]").filter({ hasText: "HiBot" }).click();

    // B 的标题跟的是 B 的 Bot，不是 A 的：名字从顶栏里读（current-bot 里还套着头像，
    // innerText 会连 emoji 一起带出来），不假设默认 Bot 叫什么
    const nameB = (await winB.locator("[data-testid=current-bot] .topbar__bot-name").innerText()).trim();
    await expect.poll(() => winB.title()).toBe(`${nameB} · HiBot`);
    expect(await winB.title()).not.toBe(await win.title());

    // A 里跟它自己的 Bot 说一句：只在 A 出现。B 停在 HiBot，两扇窗口的"当前对话"互不相干
    await say(win, "这是小周的对话");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("这是小周的对话", { timeout: 20_000 });
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("这是小周的对话");
    await expect(winB.locator("[data-testid=user-text]")).toHaveCount(0);

    // 反向也验一次：B 跟 HiBot 说一句，A 的对话不该多出一条
    await say(winB, "这是 HiBot 的对话");
    await expect(winB.locator("[data-testid=bot-text]").first()).toContainText("这是 HiBot 的对话", { timeout: 20_000 });
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("这是小周的对话");
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周");

    await freezeAnimations(win);
    await win.screenshot({ path: join(SHOT_DIR, "multiwindow-two-bots.png") });
  } finally {
    await session.close();
  }
});

test("关掉一扇窗口不影响另一扇；app.close() 仍然真的退出进程", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;
    const winB = await openSecondWindow(app, win);
    await expect(winB.locator("[data-testid=composer]")).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => app.windows().length, { timeout: 10_000 }).toBe(2);

    // 关掉 B：HIBOT_HEADLESS=1 下不拦关窗，这是既定行为（托盘常驻时才拦）
    await winB.close();
    await expect.poll(() => app.windows().length, { timeout: 10_000 }).toBe(1);

    // A 还在，而且是活的界面：能打字、值真的进了输入框
    await win.locator("[data-testid=composer]").fill("关掉另一扇之后照样能打字");
    await expect(win.locator("[data-testid=composer]")).toHaveValue("关掉另一扇之后照样能打字");
    await expect(win.locator(".pill")).toHaveText(/已连接/);

    /*
     * 最后一步本身就是断言：app.close() 要能让进程真退出。
     * 托盘挟持退出（close 被我们拦成 hide）时这个 await 会一直挂着，
     * 用例在 60s 后超时红——比"进程还在但用例过了"这种假绿好一百倍。
     */
    await session.close();
  } finally {
    await session.close();
  }
});

test("布局记忆按窗口槽位落盘：新窗口是 +32 级联，重启后第一扇回到原位", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-multiwindow-layout-"));
  const uiFile = join(home, "ui.json");
  try {
    let cascaded: { x: number; y: number; width: number; height: number };
    {
      const session = await launch(home);
      try {
        // 先把主窗口摆到一块固定的矩形上：级联的基准变成确定的，不靠默认居中值
        const idA = await windowIdOf(session.win);
        await session.app.evaluate(({ BrowserWindow }, windowId) => {
          const win = BrowserWindow.fromId(windowId);
          if (win === null) throw new Error("主窗口不见了");
          win.setBounds({ x: 120, y: 90, width: 1000, height: 700 });
        }, idA);

        const winB = await openSecondWindow(session.app, session.win);
        await expect(winB.locator("[data-testid=composer]")).toBeVisible({ timeout: 20_000 });
        cascaded = await boundsOf(session.app, await windowIdOf(winB));
        // 新窗口 = 主窗口往右下挪 32px（尺寸照抄）。这条同时守住"关掉副屏也不能开出屏外"
        // 之外的另一半：它不能叠在原位上，否则用户按一次快捷键看不到任何变化
        expect(cascaded).toEqual({ x: 152, y: 122, width: 1000, height: 700 });
      } finally {
        await session.close();
      }
    }

    // 退出之后 ui.json 里应当是**按槽位**的两份矩形，而不是单个 window
    const raw = JSON.parse(readFileSync(uiFile, "utf8")) as { window?: unknown; windows?: unknown[] };
    expect(Array.isArray(raw.windows)).toBe(true);
    expect(raw.windows).toHaveLength(2);
    expect(raw.windows?.[0]).toMatchObject({ x: 120, y: 90, width: 1000, height: 700 });
    expect(raw.windows?.[1]).toMatchObject(cascaded);
    // 旧字段仍然写着 0 号槽位：没升级的版本只认它，至少记得主窗口位置
    expect(raw.window).toMatchObject({ x: 120, y: 90 });

    // 重启：第一扇窗口回到 0 号槽位记的位置，而不是屏幕中央
    {
      const session = await launch(home);
      try {
        expect(await boundsOf(session.app, await windowIdOf(session.win))).toEqual({
          x: 120,
          y: 90,
          width: 1000,
          height: 700,
        });
      } finally {
        await session.close();
      }
    }
  } finally {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
