import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 深链落在「窗口还在加载」那条分支上的 E2E（HIB-148 留下的唯一缺口）。
 *
 * 要证明的一件事：**深链在窗口 ready 之前到达时不会丢**——它被攒住，等窗口加载完再送达，
 * 界面最终停在深链指的那一屏（hibot://open/tasks → 任务中心）。
 *
 * 这条分支是 main/index.ts 里的哪一行：
 * - deliverDeepLink 先 showMostRecentWindow()，然后判断 `win.webContents.isLoadingMainFrame()`；
 *   为真就把目标塞进 pendingDeepLinkByWindow（按窗口 id 分开攒），不直接发；
 * - did-finish-load 的处理器（createWindow 里那个）把这一条取出来、删掉、再 send。
 * 所以"深链没丢"= 这两段真的接上了：攒得住、补发得出去。
 *
 * 怎么从外部造出"送达早于 ready"（不是伪造状态，是应用自己的首启路径）：
 * 把 hibot:// URL 当**命令行参数**启动应用——双击协议链接时系统就是这么启动我们的。
 * whenReady 里先 createWindow()（里面 `void win.loadFile(...)`，loadFile 是异步的），
 * **同一拍**紧接着 `deliverDeepLink(findDeepLink(process.argv))`（index.ts:900-909）。
 * 于是投递必然发生在 loadFile 之后、did-finish-load 之前：文档还没提交，
 * 这正是 isLoadingMainFrame() 为真的窗口期。
 *
 * 为什么不走第二条路子（second-instance / 测试里直接 webContents.send）：
 * - 第二条实例（e2e/notify.spec.ts 那条）落在**已经加载完**的窗口上，走的是 deliverDeepLink
 *   末尾那句直接 send，压根不经过 pendingDeepLinkByWindow；
 * - 测试里自己 send 一次（e2e/deep-link.spec.ts 那条）跳过的正好是被测的"攒着"逻辑
 *   （它验的是渲染器收到之后怎么切界面）。两条都覆盖不到这里。
 *
 * 光看"最后面板开了"还不够：直接 send 万一也碰巧成功，用例就变成了永远绿。
 * 所以在主进程里挂一段探针（不改应用源码，只包一层记录），把启动里的顺序钉下来：
 *
 *   loadFile → deliverDeepLink 里的 show()/focus() → did-finish-load → send(hibot:deep-link)
 *
 * deliverDeepLink 判 isLoadingMainFrame() 之前必先 showMostRecentWindow()（无头启动自己不会
 * show 窗口，见 index.ts 的 showNow），所以 show()/focus() 那一刻就是那个 if 的同一瞬，
 * 探针顺手把那一刻 isLoadingMainFrame() 的返回值记下来。三类反例于是都能被逮住：
 * - 造不出前提（投递时窗口其实已经加载完）→ deliver-attempt 的 loadingMainFrame 是 false；
 * - 攒着那段失效、走了末尾的直接 send → send 会紧跟在投递那一刻，早于 did-finish-load；
 * - 攒住了但 did-finish-load 里没补发（那几行被删/改）→ 一条 send 都没有，面板也不会开。
 *
 * 第二类反例是实测过的：把 isLoadingMainFrame() 强制成 false 之后，deliverDeepLink 立刻走了
 * 末尾那条直接 send（那时 getURL() 还是空串），而**面板照样开了**——这版 Electron 里发早了
 * 的 IPC 仍然会落到后面提交的文档上。也就是说"界面最终对了"这一件事本身抓不住这条分支，
 * 顺序断言（loadFile → 投递 → did-finish-load → 唯一一次 send）才是钉住它的那根钉子。
 */

/** 主进程 → 渲染器的通道名，与 main/deep-link.ts 的 DEEP_LINK_CHANNEL 一致（e2e 不 import 主进程源码：那是另一套 tsconfig） */
const DEEP_LINK_CHANNEL = "hibot:deep-link";

/** 截图放 .tmp/（已 gitignore） */
const SHOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../.tmp");

/** 主进程探针记下的一步（记录里的时间只给人看，断言靠数组顺序，不靠时钟） */
interface ProbeStep {
  /** deliver-attempt = deliverDeepLink 里 show()/focus() 被调用那一刻，也就是它判 isLoadingMainFrame() 的同一瞬 */
  kind: "load-file" | "deliver-attempt" | "did-finish-load" | "send";
  at: number;
  /** 这一刻 webContents 的 URL；"" 表示文档还没提交 */
  url: string;
  /** 这一刻 isLoadingMainFrame() 的返回值——deliverDeepLink 分支就看它 */
  loadingMainFrame: boolean;
  /** 只有 kind=send 有值：那一次发的是哪条通道 */
  channel: string;
}

/**
 * 在主进程里挂探针：包住每扇窗口 webContents 的 loadFile / send，并监听 did-finish-load。
 *
 * **必须赶在第一扇窗口创建之前装上**（所以紧跟 electron.launch 调用）。
 * 实测 electron.launch 在主进程连上调试端口时就返回了，那时 app.whenReady 里
 * 还在 await startHost(...)，窗口一个都还没有——这个时序由下面的返回值断言守住：
 * 装探针时已经存在窗口的话，投递可能已经发生过了，这条用例就证明不了任何东西，
 * 宁可当场报出来，也不要给出一条看起来绿的假证据。
 */
async function installProbe(app: ElectronApplication, channel: string): Promise<number> {
  return app.evaluate(({ app: electronApp, BrowserWindow }, input) => {
    interface WcLike {
      send(name: string, ...args: unknown[]): void;
      loadFile(file: string): Promise<void>;
      getURL(): string;
      isLoadingMainFrame(): boolean;
      on(event: string, listener: () => void): void;
    }
    interface Step {
      kind: "load-file" | "deliver-attempt" | "did-finish-load" | "send";
      at: number;
      url: string;
      loadingMainFrame: boolean;
      channel: string;
    }
    const store = globalThis as unknown as { __deepLinkPendingProbe?: Step[] };
    const steps: Step[] = [];
    store.__deepLinkPendingProbe = steps;
    const record = (kind: Step["kind"], wc: WcLike, sentOn = ""): void => {
      steps.push({ kind, at: Date.now(), url: wc.getURL(), loadingMainFrame: wc.isLoadingMainFrame(), channel: sentOn });
    };
    const hook = (win: { webContents: unknown; show(): void; focus(): void }): void => {
      const wc = win.webContents as unknown as WcLike;
      // deliverDeepLink 走到"要不要攒着"之前必先 showMostRecentWindow()：show()/focus() 是它唯一的调用点
      // （无头启动自己不会 show，见 index.ts 的 showNow）。所以这两个记录出现的那一刻，
      // 就是 deliverDeepLink 判 isLoadingMainFrame() 的同一瞬。
      const show = win.show.bind(win);
      win.show = (): void => {
        record("deliver-attempt", wc);
        show();
      };
      const focus = win.focus.bind(win);
      win.focus = (): void => {
        record("deliver-attempt", wc);
        focus();
      };
      const send = wc.send.bind(wc) as WcLike["send"];
      wc.send = (name: string, ...args: unknown[]): void => {
        // 只记深链那一条：启动里还有别的 send，混进来会让人以为深链被发了两遍
        if (name === input.channel) record("send", wc, name);
        send(name, ...args);
      };
      const loadFile = wc.loadFile.bind(wc) as WcLike["loadFile"];
      wc.loadFile = (file: string): Promise<void> => {
        record("load-file", wc);
        return loadFile(file);
      };
      // 监听顺序：这里先注册，createWindow 里那句 did-finish-load 处理器后注册，
      // 所以记录一定排在那次补发的 send 之前（断言正是靠这个顺序）
      wc.on("did-finish-load", () => record("did-finish-load", wc));
    };
    const existing = BrowserWindow.getAllWindows();
    for (const win of existing) hook(win);
    electronApp.on("browser-window-created", (_event, win) => {
      hook(win);
    });
    return existing.length;
  }, { channel });
}

interface Launched {
  app: ElectronApplication;
  win: Page;
  /** 装探针那一刻已存在的窗口数（应为 0，见 installProbe） */
  windowsAtProbe: number;
  close(): Promise<void>;
}

/** 带 hibot://open/tasks 这个命令行参数启动：用户双击协议链接时的首启路径 */
async function openWithDeepLink(home: string): Promise<Launched> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // electronArgs 之后再追加 URL：系统交给应用的参数就长这样（开关 + URL 混在一起，deep-link.ts 只挑 hibot: 开头的）
    args: [...electronArgs(home), "hibot://open/tasks"],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    // 探针要在窗口出现之前装：electron.launch 返回时 app.whenReady 还在起宿主
    const windowsAtProbe = await installProbe(app, DEEP_LINK_CHANNEL);
    const win = await app.firstWindow();
    return {
      app,
      win,
      windowsAtProbe,
      async close(): Promise<void> {
        await app.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}

test("窗口还在加载时来的深链不会丢：hibot://open/tasks 攒到 did-finish-load 再落在任务中心", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-deeplink-pending-"));
  let launched: Launched | undefined;
  try {
    launched = await openWithDeepLink(home);
    const { app, win, windowsAtProbe } = launched;

    // 前提：探针赶上了窗口创建之前那一瞬。没赶上就说明这次没能观察到投递前的状态，
    // 后面的断言都会退化成"面板碰巧开了"——当场失败比给出假绿好。
    expect(windowsAtProbe, "探针没赶上窗口创建（启动太快），这次观察不到深链在加载中被攒住").toBe(0);

    // 界面本身要正常起来：深链不该把启动搞崩，也不该把界面换成别的东西
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 落点：任务中心真开了（懒加载面板，给足超时别卡在 chunk 上）
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 20_000 });
    // 而且开的是任务中心本身，不是"某个面板碰巧弹了"：这一段文案只在任务中心有
    await expect(win.locator("[data-testid=jobs-panel]")).toContainText("超过 5 秒的命令会转到这里继续跑");
    // 同一扇窗口仍然是正常的对话界面（深链是"打开一屏"，不是"换掉整个应用"）
    await expect(win.locator("[data-testid=composer]")).toBeVisible();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("HiBot");

    // ---- 以下是"这条分支真的被走到了"的证据，不是界面的复述 ----
    const steps = await app.evaluate(
      () => (globalThis as unknown as { __deepLinkPendingProbe?: ProbeStep[] }).__deepLinkPendingProbe ?? [],
    );
    const trace = JSON.stringify(steps);
    const loadFileAt = steps.findIndex((step) => step.kind === "load-file");
    const finishLoadAt = steps.findIndex((step) => step.kind === "did-finish-load");
    const sendSteps = steps.filter((step) => step.kind === "send");
    const attempts = steps
      .map((step, index) => ({ step, index }))
      .filter((entry) => entry.step.kind === "deliver-attempt");

    // 1) 投递真的发生了，而且发生在窗口加载中：deliverDeepLink 判 isLoadingMainFrame() 的那一刻为真。
    //    这一条是 pendingDeepLinkByWindow 那条分支的**唯一入口条件**（index.ts:266）。
    expect(attempts.length, `没观察到 deliverDeepLink 的 show()/focus() 调用；实际 ${trace}`).toBeGreaterThan(0);
    for (const entry of attempts) {
      expect(entry.step.loadingMainFrame, `投递那一刻窗口已经加载完了，这条用例就没造出"还在加载"；实际 ${trace}`).toBe(
        true,
      );
    }
    // 投递在 loadFile 之后（createWindow 就这么排的）：顺序本身把"窗口已经在加载"钉死
    expect(loadFileAt).toBeGreaterThanOrEqual(0);
    expect(attempts[0]?.index).toBeGreaterThan(loadFileAt);

    // 2) 那一刻没有直接 send——被攒住了
    expect(sendSteps, `深链应只发送一次，实际 ${trace}`).toHaveLength(1);
    // 3) 唯一的一次 send 落在 did-finish-load 之后：它来自那个补发处理器（index.ts:469-473），
    //    而不是 deliverDeepLink 末尾的直接 send（若是后者，它会紧跟在投递那一刻、早于 did-finish-load）
    expect(finishLoadAt).toBeGreaterThan(attempts[0]?.index ?? -1);
    const sendAt = steps.findIndex((step) => step.kind === "send");
    expect(sendAt, `深链必须在 did-finish-load 之后才发出去（攒着的那条被补发）；实际 ${trace}`).toBeGreaterThan(
      finishLoadAt,
    );
    // 发出去时文档已经提交（不是打在空文档上）：这正是"攒到加载完再发"的意义
    expect(sendSteps[0]?.url).not.toBe("");

    // 截图前关掉动画：headless 里 CSS 动画停在第一帧，截出来是半透明的
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await win.screenshot({ path: join(SHOT_DIR, "deeplink-pending.png") });
  } finally {
    await launched?.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
