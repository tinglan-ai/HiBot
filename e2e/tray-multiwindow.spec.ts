import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 多窗口下的托盘与关窗路径（HIB-144 + ADR-0012）的真机验收。
 *
 * 这块一直是"读代码相信"：
 * 1. 托盘菜单本身在无头环境里不存在（跑测试的机器上不该堆一排图标），于是
 *    「打开 HiBot」「新建窗口」「新建对话」三条 handler 从来没人调过；
 * 2. 无头下一律不拦关窗（Playwright 的 app.close() 靠这条路径退出），于是
 *    "关一扇 = 收进托盘 → 托盘点打开再叫回来"这条链路一步都走不到；
 * 3. 多窗口下深链落到哪一扇、"最近聚焦"到底是谁，也没有证据。
 *
 * 托盘点不了，但 handler 可以调——这是 Electron 测试的常规做法。主进程在
 * HIBOT_HEADLESS=1 时把**同一份** handler（main/index.ts 的 createTrayHandlers）与
 * 一个按产品语义跑关窗的入口挂在 globalThis.__hibotHeadless 上，这里用 app.evaluate 调它。
 * 真实运行时那是个 undefined：headless 只在测试/CI 里为真，所以它不是生产开关。
 *
 * 为什么不干脆去掉 HIBOT_HEADLESS 跑真托盘：那会在测试机上留一个真托盘图标、把
 * hibot:// 注册进这台机器的注册表、还会把窗口弹到用户脸上（并行跑的其它 spec 会被抢焦点）。
 * 于是"托盘图标画得对不对"仍然只有代码阅读——那是这条支线唯一没验的部分。
 */

/** 无头模式下的调试句柄形状（与 main/index.ts 的 HeadlessDebugHandle 对应；e2e 不 import 主进程源码） */
interface HeadlessHandle {
  tray: {
    open(): void;
    newWindow(): void;
    newChat(): void;
  };
  closeToTray(windowId: number): { prevented: boolean; hidden: boolean };
}

interface Launched {
  app: ElectronApplication;
  win: Page;
  close(): Promise<void>;
}

/** 起一次应用，等第一扇窗口连上宿主 */
async function openApp(): Promise<Launched> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-tray-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await app.close().catch(() => undefined);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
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

/**
 * 在主进程里调一次托盘 handler。
 *
 * 走的是 globalThis.__hibotHeadless（只在 HIBOT_HEADLESS=1 时存在）：拿不到就直接抛，
 * 免得"没人调"被读成"调了没反应"。
 */
async function callTray(app: ElectronApplication, name: keyof HeadlessHandle["tray"]): Promise<void> {
  await app.evaluate((_electron, method) => {
    const handle = (globalThis as unknown as { __hibotHeadless?: HeadlessHandle }).__hibotHeadless;
    if (handle === undefined) throw new Error("没有调试句柄：这次启动不是 headless？");
    handle.tray[method as keyof HeadlessHandle["tray"]]();
  }, name);
}

/**
 * 按产品语义关一次窗（= 收进托盘），返回 preventDefault 是否被调用、窗口是否已隐藏。
 *
 * 无头下一律不拦关窗（Playwright 的 app.close() 靠它退出），所以这里借调试句柄把
 * 真窗口上那个 close 监听器原样跑一遍：跑的是产品代码，没有一个测试专用的分支。
 */
async function closeToTray(app: ElectronApplication, id: number): Promise<{ prevented: boolean; hidden: boolean }> {
  return app.evaluate((_electron, windowId) => {
    const handle = (globalThis as unknown as { __hibotHeadless?: HeadlessHandle }).__hibotHeadless;
    if (handle === undefined) throw new Error("没有调试句柄：这次启动不是 headless？");
    return handle.closeToTray(windowId as number);
  }, id);
}

/** 这扇页面的窗口编号（preload 同步问主进程要的，写在根元素上），也是挑窗口的唯一凭据 */
async function windowIdOf(win: Page): Promise<number> {
  const raw = await win.locator(".shell").getAttribute("data-window-id");
  const id = Number(raw);
  if (raw === null || !Number.isInteger(id)) throw new Error(`这扇页面没有 data-window-id（${String(raw)}）`);
  return id;
}

/** 在主进程里读窗口的 isVisible：无头下窗口创建时是隐藏的，show()/hide() 都能被它看见 */
async function visibleOf(app: ElectronApplication, id: number): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }, windowId) => BrowserWindow.fromId(windowId as number)?.isVisible() ?? false, id);
}

/** 还活着的窗口对象（含隐藏的）。关掉的那扇会从这里消失，收进托盘的不会 */
async function liveWindowIds(app: ElectronApplication): Promise<number[]> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => win.id).toSorted((a, b) => a - b),
  );
}

/** 开第二扇窗口并等它出界面：走托盘「新建窗口」这条入口（另一条是渲染器的 Ctrl+Shift+N） */
async function trayNewWindow(app: ElectronApplication): Promise<Page> {
  const created = app.waitForEvent("window");
  await callTray(app, "newWindow");
  const win = await created;
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return win;
}

/**
 * 派发一次"第二次启动"。
 *
 * 走真的 app 事件而不是自己构造一条 IPC：second-instance 里那两步——findDeepLink(argv)
 * 解析、deliverDeepLink 挑窗口——正是多窗口下最容易挑错的那段。传给它的 argv 就是
 * Windows 上系统真正交过来的形状（exe 参数 + 深链）。
 */
async function emitSecondInstance(app: ElectronApplication, url: string): Promise<void> {
  await app.evaluate(({ app: electronApp }, argv) => {
    electronApp.emit("second-instance", {}, argv as string[]);
  }, ["electron.exe", url]);
}

/** 给一扇窗口焦点。无头下窗口默认不显示，必须先 show：隐藏窗口在 Windows 上拿不到焦点 */
async function focusWindow(app: ElectronApplication, id: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, windowId) => {
    const win = BrowserWindow.fromId(windowId as number);
    if (win === null) throw new Error("窗口已经不在了");
    win.show();
    win.focus();
  }, id);
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id ?? null))
    .toBe(id);
}

test("托盘「新建窗口」开出第二扇，两扇各有自己的 DOM；「新建对话」只挪光标不开窗", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;
    expect(app.windows()).toHaveLength(1);
    const idA = await windowIdOf(win);

    const winB = await trayNewWindow(app);
    await expect.poll(() => app.windows().length, { timeout: 10_000 }).toBe(2);
    // 两扇的编号必须不同：相同说明 data-window-id 没接上主进程，后面的"哪一扇"全是猜的
    const idB = await windowIdOf(winB);
    expect(idB).not.toBe(idA);

    // 第二扇是完全的一份界面（连得上宿主、Bot 列表在），不是一张空壳
    await expect(winB.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=composer]")).toBeVisible();
    await expect(winB.locator("[data-testid=composer]")).toBeVisible();
    expect(await win.locator(".shell").evaluate((node) => node.isConnected)).toBe(true);
    expect(await winB.locator(".shell").evaluate((node) => node.isConnected)).toBe(true);

    /*
     * 第三条 handler：托盘「新建对话」= 把最近那扇拎到眼前 + 请渲染器聚焦输入框。
     * 它**不该**开新窗口（那正是最可能接错的一条：接成 newWindow 时窗口数会变 3），
     * 所以两头都断言：窗口数不变、光标真的进了输入框。
     */
    await expect(winB.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
    // 先把焦点挪到别处，否则"一开始就在输入框里"会让这条测试白过
    await winB.locator("[data-testid=open-settings]").focus();
    await expect
      .poll(() => winB.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("open-settings");

    await callTray(app, "newChat");
    await expect
      .poll(() => winB.evaluate(() => document.activeElement?.getAttribute("data-testid")), { timeout: 10_000 })
      .toBe("composer");
    expect(await liveWindowIds(app)).toEqual([idA, idB]);
  } finally {
    await session.close();
  }
});

test("关一扇 = 收进托盘：进程与窗口对象都还在，另一扇照常能用；托盘点「打开」把它叫回来", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;
    const idA = await windowIdOf(win);
    const pid = app.process().pid;
    const processAlive = (): boolean => {
      if (pid === undefined) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const winB = await trayNewWindow(app);
    const idB = await windowIdOf(winB);
    await expect.poll(() => app.windows().length, { timeout: 10_000 }).toBe(2);

    // 无头下建出来的窗口都是隐藏的：先确认这一点，后面"收进托盘"才看得出变化
    expect(await visibleOf(app, idA)).toBe(false);
    expect(await visibleOf(app, idB)).toBe(false);

    // 托盘「打开 HiBot」= 把最近那扇叫回来（此刻是后建的 B），不是随便一扇
    await callTray(app, "open");
    await expect.poll(() => visibleOf(app, idB)).toBe(true);
    expect(await visibleOf(app, idA)).toBe(false);

    /*
     * 关 B。无头下一律不拦关窗（既定行为），所以这里借 headless 调试句柄按**产品语义**
     * 跑一次真窗口上的那个 close 监听器：它必须 preventDefault + hide，而不是把窗口关掉。
     */
    const outcome = await closeToTray(app, idB);
    expect(outcome).toEqual({ prevented: true, hidden: true });

    // 三件事各自都要验：阻止了关闭、窗口对象还在（隐藏）、进程没退
    expect(await visibleOf(app, idB)).toBe(false);
    await expect.poll(() => liveWindowIds(app)).toEqual([idA, idB]);
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }, windowId) => BrowserWindow.fromId(windowId as number) !== null, idB))
      .toBe(true);
    expect(processAlive()).toBe(true);

    // 另一扇照常能用：能打字、值真的进了输入框、宿主连接没断
    await win.locator("[data-testid=composer]").fill("关掉另一扇之后照样能打字");
    await expect(win.locator("[data-testid=composer]")).toHaveValue("关掉另一扇之后照样能打字");
    await expect(win.locator(".pill")).toHaveText(/已连接/);

    /*
     * 托盘点「打开 HiBot」把它叫回来。能叫回**同一扇**本身就是注册表的证据：
     * 如果 close 时它的登记被摘掉了，"最近窗口"会变成 undefined，托盘会新建一扇——
     * 那样窗口数变成 3、可见的是一扇新 id。
     */
    await callTray(app, "open");
    await expect.poll(() => visibleOf(app, idB)).toBe(true);
    expect(await liveWindowIds(app)).toEqual([idA, idB]);
    expect(await windowIdOf(winB)).toBe(idB);
    expect(processAlive()).toBe(true);
  } finally {
    await session.close();
  }
});

test("多窗口下的深链落到最后获得焦点的那扇，而不是最后创建的那扇", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;
    const idA = await windowIdOf(win);
    const winB = await trayNewWindow(app);
    const idB = await windowIdOf(winB);
    await expect(winB.locator("[data-testid=composer]")).toBeVisible({ timeout: 20_000 });

    // 先给**先建的那扇**（A）焦点：此刻"最近"不等于"最后创建的"，两条规则分得开了
    await focusWindow(app, idA);
    await emitSecondInstance(app, "hibot://open/tasks");
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 20_000 });
    // 只落在 A：B 里不该有它（落错窗口的现场就是用户在另一边找不见东西）
    await expect(winB.locator("[data-testid=jobs-panel]")).toHaveCount(0);

    // 焦点换到 B，再派一条不同的深链：落点必须跟着焦点走
    await focusWindow(app, idB);
    await emitSecondInstance(app, "hibot://open/approvals");
    await expect(winB.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=approvals-panel]")).toHaveCount(0);
    // A 里那条任务中心还在：第二条深链没有把它顶掉
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible();
    expect(await liveWindowIds(app)).toEqual([idA, idB]);
  } finally {
    await session.close();
  }
});

test("两扇都收进托盘之后进程还在：window-all-closed 不该被触发", async () => {
  const session = await openApp();
  try {
    const { app, win } = session;
    const idA = await windowIdOf(win);
    const pid = app.process().pid;
    const processAlive = (): boolean => {
      if (pid === undefined) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const winB = await trayNewWindow(app);
    const idB = await windowIdOf(winB);
    await expect(winB.locator("[data-testid=composer]")).toBeVisible({ timeout: 20_000 });

    // 两扇都点 ×：都只是收进托盘，谁都没被真的关掉
    expect(await closeToTray(app, idA)).toEqual({ prevented: true, hidden: true });
    expect(await closeToTray(app, idB)).toEqual({ prevented: true, hidden: true });
    expect(await visibleOf(app, idA)).toBe(false);
    expect(await visibleOf(app, idB)).toBe(false);

    /*
     * 这一刻用户眼前什么都没有，但窗口对象都还在、进程也在。
     * 把"收进托盘"误写成真的 close 时，window-all-closed 会立刻把应用送走——
     * 用户点完 × 就再也回不来，比"托盘图标没了"严重得多，所以这条单独守。
     */
    await expect.poll(() => liveWindowIds(app)).toEqual([idA, idB]);
    expect(processAlive()).toBe(true);

    // 托盘也还在：点「打开 HiBot」能把最近那扇（B）叫回来
    await callTray(app, "open");
    await expect.poll(() => visibleOf(app, idB)).toBe(true);
    expect(await liveWindowIds(app)).toEqual([idA, idB]);
    await expect(win.locator(".pill")).toHaveText(/已连接/);
  } finally {
    await session.close();
  }
});
