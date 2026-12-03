import { writeSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { BrowserWindow, app, dialog, ipcMain, nativeTheme, safeStorage, screen, shell } from "electron";
import { clearPending, startHost, writePending, type HostHandle, type SecretBox } from "@hibot/host";
import {
  DEEP_LINK_CHANNEL,
  DEEP_LINK_PROTOCOL,
  describeRegistration,
  findDeepLink,
  parseDeepLink,
  type DeepLinkTarget,
} from "./deep-link.js";
import { createStartupLog } from "./startup-log.js";
import { detectInstallLayout } from "./portable-update.js";
import { formatException, symbolizeStack, type ExceptionDetailsLike } from "./renderer-stack.js";
import { AUTOSTART_ARG, isAutostartEnabled, setAutostart } from "./autostart.js";
import { createTray, type TrayHandlers } from "./tray.js";
import { createHostStartOptions } from "./host-options.js";
import {
  DEFAULT_UI_PREFS,
  WINDOW_BACKGROUND,
  pickUiPatch,
  readUiFile,
  uiPrefsFile,
  writeUiPrefs,
  type ResolvedTheme,
  type UiFile,
  type UiPrefs,
} from "./ui-prefs.js";
import {
  MIN_HEIGHT,
  MIN_WIDTH,
  cascade,
  clampToVisibleScreen,
  readWindowLayout,
  writeWindowLayout,
  type DisplayLike,
} from "./window-state.js";
import { MAX_WINDOWS, createWindowRegistry } from "./windows.js";

// P-01：启动期日志必须早于 electron-log / pino，也必须早于单实例锁。
// 拿不到锁时正式日志根本不会初始化，而"启动即静默退出"正是从这条路径来的。
const startupLog = createStartupLog();
startupLog.stage("enter", {
  platform: process.platform,
  version: app.getVersion(),
  electron: process.versions.electron ?? "unknown",
  // 打包后这个路径能看出是不是跑错了 exe（Insider / 安装目录问题的第一步）
  execPath: process.execPath,
});

// 与 startHost 的默认数据目录保持一致；日志里记的必须是真正落库的那个目录
const dataDir = join(
  process.env.HIBOT_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".hibot"),
  "",
);
startupLog.stage("userData", { dir: dataDir });

/**
 * 无头模式（E2E / 截图）：
 * 不建托盘、不拦截关窗。这两件都必须一起关——只关一半的话，托盘图标会在一台跑测试的机器上
 * 堆成一个列表，而 app.close() 会被"收进托盘"挂住，整轮测试卡死（M2-HIB-144 的硬约束）。
 */
const headless = process.env.HIBOT_HEADLESS === "1";
/** 开机自启带的参数：这次启动只到托盘，不把窗口弹到用户脸上 */
const startHidden = process.argv.includes(AUTOSTART_ARG);

/**
 * 显式要求这次启动把 hibot:// 注册给系统。
 *
 * 为什么要有：setAsDefaultProtocolClient 至今没有任何自动化测试真正执行过它——无头跑测试
 * 不该改这台机器的注册表，于是"注册到底成不成"一直只能靠读代码相信。带上这个开关就可以
 * 一条命令验证完，结果进启动日志（protocol.registered），失败带原因。
 */
const shouldRegisterProtocol = process.argv.includes("--register-protocol");

/**
 * 只打印"按当前平台会注册成什么"并退出，**不写注册表**。
 *
 * 这是协议注册唯一能自动跑的验证路径：它打印的就是 describeRegistration 的结果，
 * 与真正注册用的是同一份计算，所以"打印对了、注册却不对"只可能出在注册表那一侧。
 */
const printProtocol = process.argv.includes("--print-protocol");

/**
 * 渲染进程的堆栈要不要符号化（详见 main/renderer-stack.ts）。**默认关，显式置 HIBOT_SYMBOLIZE=1 才开。**
 *
 * 为什么不做成"开发时默认开"：符号化要从 CDP 拿结构化堆栈，而一个 WebContents 只能挂
 * 一个调试器——挂上之后 DevTools 就打不开了（那是开发时更常用的东西）。
 * 所以让需要它的人自己开，别把"顺手能开 DevTools"这个日常动作弄坏。
 *
 * 打包产物里也不开：没有随包分发的 .map，符号化只会空转。
 */
const symbolizeRendererStacks = process.env.HIBOT_SYMBOLIZE === "1";

/** 崩溃详情进日志前截断：一个超长堆栈不该把启动日志撑成几 MB */
const CRASH_TEXT_MAX = 4000;
function clipCrashText(text: string): string {
  return text.length > CRASH_TEXT_MAX ? text.slice(0, CRASH_TEXT_MAX) + "…" : text;
}

// 启动早期（日志库就绪前）的崩溃只能靠这里留下证据
process.on("uncaughtException", (error) => {
  startupLog.stage("crash", {
    kind: "uncaughtException",
    message: clipCrashText(error.message),
    stack: clipCrashText(error.stack ?? ""),
  });
});
process.on("unhandledRejection", (reason) => {
  startupLog.stage("crash", {
    kind: "unhandledRejection",
    message: clipCrashText(reason instanceof Error ? reason.message : String(reason)),
    stack: clipCrashText(reason instanceof Error ? (reason.stack ?? "") : ""),
  });
});

// Windows 上必须显式设置 AppUserModelID，否则任务栏图标与通知不生效
if (process.platform === "win32") app.setAppUserModelId("com.hibot.app");

let host: HostHandle | undefined;
/**
 * 所有窗口的登记处，取代原来的 mainWindow 单例。
 *
 * 多窗口之后"把窗口叫到眼前"问的是"最近那扇在哪"，而单例只答得出"最后创建的那扇"：
 * 用户在窗口 B 里打字、托盘点「打开 HiBot」，却弹出 A——就是这条分支写错的样子。
 * 为什么是它而不是裸 Map：见 main/windows.ts 顶部。
 */
const windows = createWindowRegistry<BrowserWindow>();
/** 托盘对象必须留一个引用：交给 GC 之后图标会自己消失 */
let tray: Electron.Tray | null = null;

/**
 * 界面偏好（关闭行为、窗口记忆、底色）的当前值。
 * ready 之前是默认值，ready 之后从 ui.json 读；每次写入都整体重读，内存里不维护第二份副本。
 */
let uiFile: UiFile = { ...DEFAULT_UI_PREFS, resolvedTheme: "light", window: null };

/** 系统当前的浅/深偏好：只在这里取一次口径，ready 之后 nativeTheme 才可用 */
function systemTheme(): ResolvedTheme {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function titleBarOverlay(theme: ResolvedTheme): Electron.TitleBarOverlay {
  return { color: "#00000000", symbolColor: theme === "dark" ? "#f4efeb" : "#211a17", height: 56 };
}

function syncTitleBarOverlay(): void {
  if (process.platform !== "win32") return;
  for (const win of windows.list()) win.setTitleBarOverlay(titleBarOverlay(uiFile.resolvedTheme));
}

/**
 * 真的在退出了。
 *
 * before-quit 里置位，close 处理器据此放行——否则 app.quit() 会被"收进托盘"的逻辑
 * 拦成 hide()，退出菜单点了没反应，E2E 的 app.close() 也会一直挂到超时。
 */
let isQuitting = false;

/**
 * 自动更新的最后一步：写待装标记 → 启动安装器 → 自己退出。
 *
 * 为什么要写标记：安装器（Setup.exe 解压后带 --install-mode 起来的那个进程）
 * 没法判断"这次是用户双击了安装包，还是软件自己发起的更新"。标记就是那个区别，
 * 它由我们写、安装器读，读完删掉——所以用户下次手动双击安装包仍然是正常安装界面。
 *
 * 为什么要等 1.5 秒再退：这一次请求的响应还没发出去。立刻 quit 会让渲染器拿到
 * ECONNRESET，用户看到的不是"正在更新"，而是一条莫名的网络错误。
 */
async function applyUpdateNow(input: { setupPath: string; version: string }): Promise<void> {
  const installDir = dirname(app.getPath("exe"));
  const layout = await detectInstallLayout(installDir, dataDir);
  if (layout.state !== "portable") throw new Error(`${layout.reason}。已下载的更新包仍保留在 ${input.setupPath}，可手动解压覆盖应用目录。`);
  if (!input.setupPath.toLowerCase().endsWith(".zip")) throw new Error("更新包不是便携 ZIP，文件仍保留在下载目录，可手动安装。");
  if (process.platform !== "win32") throw new Error("便携自动替换目前仅支持 Windows，下载包已保留，可手动更新。");

  const stagingRoot = await mkdtemp(join(dirname(installDir), ".hibot-update-"));
  const stagingDir = join(stagingRoot, "new");
  const helperDir = join(stagingRoot, "runner");
  const backupDir = `${installDir}.hibot-backup-${Date.now()}`;
  const helperPath = join(helperDir, "portable-update-helper.cjs");
  const runnerPath = join(helperDir, "HiBot-runner.exe");
  const logPath = join(dataDir, "update-error.log");
  try {
    await Promise.all([mkdir(stagingDir, { recursive: true }), mkdir(helperDir, { recursive: true })]);
    const archiver = join(process.resourcesPath, "7za.exe");
    execFileSync(archiver, ["x", input.setupPath, `-o${stagingDir}`, "-y"], { stdio: "ignore" });
    const helperSource = app.isPackaged
      ? join(process.resourcesPath, "portable-update-helper.cjs")
      : join(app.getAppPath(), "src", "main", "portable-update-helper.cjs");
    await copyFile(helperSource, helperPath);
    await copyFile(process.execPath, runnerPath);
    await writePending(dataDir, { version: input.version, installDir, pid: process.pid, requestedAt: new Date().toISOString() });
    const child = spawn(runnerPath, [helperPath, installDir, stagingDir, backupDir, dataDir, String(process.pid), join(dataDir, "update-pending.json"), logPath, stagingRoot, join(installDir, "HiBot.exe")], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    child.once("error", async (error) => {
      await clearPending(dataDir);
      await rm(stagingRoot, { recursive: true, force: true });
      const detail = error instanceof Error ? error.message : String(error);
      startupLog.stage("crash", { kind: "portable-update-launch", message: detail, stack: error instanceof Error ? error.stack ?? "" : "" });
      dialog.showErrorBox("HiBot 更新启动失败", detail);
    });
    child.unref();
  } catch (error) {
    await clearPending(dataDir);
    await rm(stagingRoot, { recursive: true, force: true });
    throw error;
  }
  setTimeout(() => {
    isQuitting = true;
    app.quit();
  }, 1500);
}

/**
 * 无头模式下关窗照旧放行（Playwright 的 app.close() 靠这条路径退出）。
 *
 * 值恒等于 headless：真实运行时 headless 为 false，这个变量就一直是 false，
 * 也没有任何开关能改它。唯一会临时拨成 false 的是下面 `__hibotHeadless` 调试句柄里的
 * closeToTray——那个句柄只在 HIBOT_HEADLESS=1 时存在，用来让 E2E 把"关一扇 = 收进托盘"
 * 这条产品语义原样跑一遍（无头下不拦关窗，否则这条链路一步都走不到）。
 */
let headlessSkipsCloseIntercept = headless;

/** 自启启动时的第一扇窗不显示；之后的窗口（用户点托盘、activate）照常弹出来 */
let pendingHiddenStart = startHidden;

/**
 * 把宿主 origin/token 与首帧主题交给渲染器。
 * 不走页面 URL（会留在地址栏/历史记录里），走 preload 的 additionalArguments + contextBridge。
 */
function bootstrapArgs(): string[] {
  if (!host) return [];
  return [
    `--hibot-origin=${host.origin}`,
    `--hibot-token=${host.token}`,
    /*
     * 首帧骨架的配色必须和窗口底色同一个来源：ui.json 里已经解析好的 light|dark（见下面
     * backgroundColor）。preload 在文档创建时把它写到 <html data-theme>，早于首帧；
     * 否则 index.html 只能拿系统偏好猜，用户手选深色 + 系统浅色时骨架会是一块浅灰。
     */
    `--hibot-theme=${uiFile.resolvedTheme}`,
  ];
}

/**
 * 显示器工作区，主屏固定排第一。
 * clampToVisibleScreen 用"第一块"当兜底屏，顺序不能靠 getAllDisplays() 自己的顺序。
 */
function displayList(): DisplayLike[] {
  const primary = screen.getPrimaryDisplay();
  const others = screen.getAllDisplays().filter((display) => display.id !== primary.id);
  return [primary, ...others].map((display) => ({ workArea: display.workArea }));
}

/**
 * 记下窗口的位置与尺寸。
 *
 * 用 getNormalBounds()：最大化/全屏状态下 getBounds() 给的是整块屏幕，
 * 拿它当"窗口大小"记忆，用户取消最大化后就得到一个满屏的普通窗口。
 *
 * 逐槽位读-改-写，而不是整体重写：**已经关掉的窗口的槽位必须留着**。整体重写会让
 * "关掉窗口 2 再开一扇"退化成默认位置，用户看到的是"位置记忆坏了"。
 *
 * @param one 只记这一扇（关窗那一刻用）；不传就记下所有活着的窗口（退出时用）
 */
function saveWindowState(one?: BrowserWindow): void {
  if (!uiFile.rememberWindow) return;
  const file = uiPrefsFile(dataDir);
  const layout = readWindowLayout(file);
  for (const win of one === undefined ? windows.list() : [one]) {
    const slot = windows.slotOf(win.id);
    if (slot === undefined || win.isDestroyed()) continue;
    layout[slot] = { ...win.getNormalBounds(), maximized: win.isMaximized() };
  }
  writeWindowLayout(file, layout);
}

/**
 * 把"最近那扇窗口"拎到眼前：隐藏、最小化、已经关掉三种情况都要能叫回来。
 * 一扇都不剩（全关了 / 冷启动）就新建一扇——托盘「打开 HiBot」、macOS activate、
 * 第二次启动、深链全走这条路径。
 */
function showMostRecentWindow(): BrowserWindow | undefined {
  const recent = windows.recent();
  if (recent === undefined) return createWindow();
  if (recent.isMinimized()) recent.restore();
  recent.show();
  recent.focus();
  return recent;
}

/**
 * 还没窗口可发时先攒着的深链目标（HIB-148）。
 *
 * 攒着的原因：主进程在 did-finish-load 之前发过去的消息落在空文档上，
 * 渲染器一侧根本没挂监听。首启就带 hibot://... 时这是**必然**发生的时序。
 */
let pendingDeepLink: DeepLinkTarget | null = null;

/**
 * 已经有窗口、但那扇还没加载完时的深链，按窗口 id 分开攒。
 *
 * 不能跟上面共用一格：多窗口时 A 的 did-finish-load 会把派人给 B 的链接发到 A 上，
 * 用户点了链接却落在另一个窗口里。窗口真关掉时这一格要一起清（见 closed 事件）。
 */
const pendingDeepLinkByWindow = new Map<number, DeepLinkTarget>();

/**
 * 把深链送到渲染器：能叫到前台、坏了也不影响审批。
 *
 * 发给**最后获得焦点的**窗口：那是用户正在看的那个，也是他期待的落点。
 * 窗口全没了时 showMostRecentWindow 会重建一个，重建的窗口加载完再补发，
 * 所以"点链接 → 应用起来 → 落在需要你面板"这条路径不依赖窗口是否已存在。
 */
function deliverDeepLink(target: DeepLinkTarget): void {
  // macOS 的 open-url 可能早于 ready：那时候连 BrowserWindow 都还不能建
  if (!app.isReady()) {
    pendingDeepLink = target;
    return;
  }
  // 开始投递就把手里攒的那份作废：否则同一份链接会留在"还没窗口时"这一格里，
  // 下一扇窗口建好时又被放一遍
  pendingDeepLink = null;
  const win = showMostRecentWindow();
  if (win === undefined) {
    pendingDeepLink = target;
    return;
  }
  if (win.webContents.isLoadingMainFrame()) {
    pendingDeepLinkByWindow.set(win.id, target);
    return;
  }
  win.webContents.send(DEEP_LINK_CHANNEL, target);
}

/** 注册与打印共用的入参：只从 process 上取那三个字段，保证两条路径算的是同一件事 */
function registrationInput(): { defaultApp: boolean; execPath: string; entry: string | undefined } {
  return { defaultApp: process.defaultApp === true, execPath: process.execPath, entry: process.argv[1] };
}

/**
 * 只打印"会注册成什么"然后退出。
 *
 * 放在单实例锁与 whenReady 之前：这条路径不建窗口、不起宿主、不碰注册表，
 * 所以另一台 HiBot 正在运行时它照样能回答，跑一次只花一次 Electron 启动的时间。
 */
if (printProtocol) {
  // writeSync：process.exit 会截断管道里还没刷出去的异步 stdout，自动化就什么都断言不到
  writeSync(
    1,
    JSON.stringify({ kind: "protocol-registration", ...describeRegistration(registrationInput()) }) + "\n",
  );
  process.exit(0);
}

/**
 * 把 hibot:// 注册给本应用。
 *
 * 未打包时（process.defaultApp）必须把 execPath 与入口一起交给系统：只注册协议名
 * 的话，系统会去启动一个裸的 electron.exe，它不知道要跑哪个应用——这是 Electron
 * 文档里明确要求分开处理的分支。这条判断只有一份，在 describeRegistration（deep-link.ts）。
 *
 * 失败只 warn：注册表被组策略锁住、或用户另外装了一个抢注同一协议的软件时，
 * 深链不生效而已，应用必须照常启动。
 */
function registerDeepLinkProtocol(): void {
  const plan = describeRegistration(registrationInput());
  try {
    const registered =
      plan.args.length > 0
        ? app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL, plan.executable, plan.args)
        : app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL);
    // 真机验证时要能一眼看出"注册了没有、没成是为什么"，所以结论与原因写在同一行日志里
    startupLog.stage(
      "protocol",
      registered ? { registered } : { registered, reason: "系统没有接受注册（组策略锁住或已被别的程序占用）" },
    );
    if (!registered) console.warn("[hibot] hibot:// 没能注册（深链将不可用）");
  } catch (error) {
    startupLog.stage("protocol", {
      registered: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    console.warn("[hibot] 注册 hibot:// 失败（深链将不可用）", error);
  }
}

/**
 * 把渲染进程的未捕获异常连堆栈一起打到主进程终端，能还原的帧附上源码位置。
 *
 * 走 CDP 而不是 `console-message`：实测 console-message 的 message 只有第一行
 * （`Uncaught Error: xxx`）、sourceId 是空串，**没有堆栈可还原**；
 * `Runtime.exceptionThrown` 才带 callFrames（url + 行列），这是"用现成能力、
 * 不装依赖"里唯一拿得到结构化位置的路径。
 *
 * 失败一律让它失败得安静：调试器被占（DevTools 开着）就留一行提示，不影响启动。
 */
function attachRendererExceptionLog(contents: Electron.WebContents): void {
  try {
    contents.debugger.attach("1.3");
  } catch (error) {
    console.warn("[hibot] 渲染器堆栈符号化没挂上（调试器已被占用，比如 DevTools 已打开）：", error instanceof Error ? error.message : String(error));
    return;
  }
  contents.debugger.on("message", (_event, method, params) => {
    if (method !== "Runtime.exceptionThrown") return;
    const details = (params as { exceptionDetails?: ExceptionDetailsLike }).exceptionDetails;
    if (details === undefined) return;
    // 没有 .map 时 symbolizeStack 原样返回：原堆栈照打，不会因为缺 map 就丢信息
    console.error("[hibot] 渲染器未捕获异常:\n" + symbolizeStack(formatException(details)));
  });
  void Promise.resolve(contents.debugger.sendCommand("Runtime.enable")).catch(() => undefined);
}

/**
 * 开一扇窗口。第一次调用是启动那扇，之后是 Ctrl+Shift+N 与托盘「新建窗口」。
 *
 * 位置三选一（优先级从高到低）：这个槽位记住的矩形 → 最近那扇窗口往右下级联 32px →
 * 主屏居中。三者最后都要过 clampToVisibleScreen：窗口一旦以屏幕外的坐标创建，
 * 用户拿不到它，只能杀进程（P-01 里"双击没反应"就是这个样子）。
 */
function createWindow(): BrowserWindow | undefined {
  if (windows.count() >= MAX_WINDOWS) {
    // 按住 Ctrl+Shift+N 时 keydown 会连发：到顶就聚焦，不再开新的（每扇 = 一个渲染进程）
    return showMostRecentWindow();
  }

  // 记忆优先：算出"一定看得见"的矩形，再交给 BrowserWindow
  const file = uiPrefsFile(dataDir);
  const layout = uiFile.rememberWindow ? readWindowLayout(file) : [];
  // 槽位决定恢复哪一组位置记忆：0 号是启动那扇，之后的号由"最小空闲"分配
  const slot = windows.nextSlot();
  const recent = windows.recent();
  const stored =
    layout[slot] ??
    (recent === undefined ? null : cascade({ ...recent.getNormalBounds(), maximized: recent.isMaximized() }));
  const restored = clampToVisibleScreen(stored, displayList());

  const win = new BrowserWindow({
    x: restored.x,
    y: restored.y,
    width: restored.width,
    height: restored.height,
    // 720×600 DIP；900 CSS 像素以下用抽屉。Windows 标题栏与 56px 顶栏共用同一行，
    // 因此最小窗口保有原来被系统标题栏占用的对话区高度。
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    // 冷启动底色：深色主题下这一帧是用户在 CSS 落地前唯一看到的东西，
    // 写死浅色就会闪白（M2 上一轮记下的缺陷）。值来自 ui.json 的解析结果，见 ui-prefs.ts。
    backgroundColor: WINDOW_BACKGROUND[uiFile.resolvedTheme],
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : process.platform === "win32" ? "hidden" : "default",
    ...(process.platform === "win32" ? { titleBarOverlay: titleBarOverlay(uiFile.resolvedTheme) } : {}),
    webPreferences: {
      // 用 app.getAppPath() 而不是 __dirname：主进程被 rollup 拆成 chunks/ 下的文件之后，
    // __dirname 变成 out/main/chunks，../preload 就指到不存在的地方去了
    preload: join(app.getAppPath(), "out", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 窗口最小化时 Chromium 默认会节流渲染，流式 token 会停住。
      // 这是个"开着不关"的工具，最小化时回合还在跑，不该被节流。
      backgroundThrottling: false,
      additionalArguments: bootstrapArgs(),
    },
  });

  if (restored.maximized) win.maximize();

  /*
   * 窗口显示时机（HIB-141）：建完就显示，**不再等 ready-to-show**。
   *
   * 以前是 show: false + once("ready-to-show", show)。那一等等的是"渲染器已经产出了第一帧"，
   * 而隐藏窗口产帧被 Chromium 压得极慢（《07-性能实测报告》§2.3：无头模式 1.2 秒只有 2 帧），
   * 于是窗口出现在"可交互之后"：《07》§12 的桌面值是 114ms，2026-11-20 真窗口重复量到
   * 90–155ms（e2e/lcp.spec.ts，12 次）。这段时间用户在盯着桌面，屏幕上什么都没有。
   *
   * 现在建完就 show：窗口底色由 backgroundColor 定（ui.json 里的主题色，见 ui-prefs.ts），
   * 内容由渲染器随后补上。实测窗口显示从 925ms 提前到 490ms（中位；真窗口 12 次，
   * boot:shown 打点 vs isVisible 轮询），而"可交互"没有变慢（785→770ms，噪声内）。
   * 代价是这段约 500ms 里窗口只有一块底色，而不是"等第一帧就位再整块弹出来"——
   * 注意首帧本身就落在 React 首次提交之后，所以 index.html 的静态骨架也是在同一帧里
   * 被真界面顶掉的（它兜的是"提交晚于首帧"的尾巴），LCP 因此没有变化（《07》§13）。
   *
   * 两种情况仍然不显示：无头模式（E2E / 截图）与开机自启的 --hidden（只进托盘）。
   */
  const showNow = !headless && !pendingHiddenStart;
  pendingHiddenStart = false;
  if (showNow) {
    win.show();
    /**
     * 打点而不是让测量端轮询 isVisible()：窗口显示之后就绪即显示，
     * 测量脚本拿到窗口句柄时它往往已经可见，"轮询到的时刻"只能是上界。
     * 这里记的是 show() 真的执行了的那一刻（误差 = 一次同步 fs 追加）。
     */
    startupLog.stage("shown", { mode: "eager" });
  }

  /*
   * 点 × 的语义：收进托盘（默认）或直接退出。
   *
   * saveWindowState 放在拦截之前：托盘常驻时窗口几乎不会真的 close，
   * 等到退出那一刻再记，记住的是"上次隐藏时的位置"，托盘里放一夜就过期了。
   *
   * 关掉最后一扇窗口时行为不变：closeToTray 开着就只是隐藏（进程留在托盘里），
   * 关掉时 window-all-closed 照旧在非 macOS 上退出应用。
   */
  win.on("close", (event) => {
    saveWindowState(win);
    // 无头模式不拦截：Playwright 的 app.close() 靠这条路径退出（见 headlessSkipsCloseIntercept）
    if (headlessSkipsCloseIntercept || isQuitting || !uiFile.closeToTray) return;
    event.preventDefault();
    win.hide();
  });

  // 真关掉之后才从注册表摘掉：close 里摘会让"最近窗口"指向一扇正在死的窗口
  win.on("closed", () => {
    windows.remove(win.id);
    pendingDeepLinkByWindow.delete(win.id);
  });

  // 深链、托盘、单实例、activate 问的都是"最后获得焦点的那扇"
  win.on("focus", () => windows.noteFocused(win.id));

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  // 渲染器崩溃时把压缩位置还原成源码位置（只影响调试；默认关，见 symbolizeRendererStacks）
  if (symbolizeRendererStacks) attachRendererExceptionLog(win.webContents);

  // 这扇窗就绪后补发攒给它的深链（首启带链接、或窗口重建后又来链接）
  win.webContents.on("did-finish-load", () => {
    const target = pendingDeepLinkByWindow.get(win.id);
    pendingDeepLinkByWindow.delete(win.id);
    if (target !== undefined && !win.isDestroyed()) win.webContents.send(DEEP_LINK_CHANNEL, target);
  });

  // 登记要在 load 之前：渲染器首帧就会用 data-window-id 标记自己，那之前注册表里得先有它
  windows.add(win, slot);

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(app.getAppPath(), "out", "renderer", "index.html"));
  }
  return win;
}

/**
 * 渲染器 → 主进程：开一扇新窗口。
 *
 * Ctrl+Shift+N 由 preload 捕获后走这里，托盘「新建窗口」直接调 createWindow——
 * 两条入口最终落在同一个函数上，行为不会分叉。通道名与 preload/index.ts 一致
 * （preload 不 import 主进程代码：那是两套 tsconfig 与两套构建产物）。
 */
const NEW_WINDOW_CHANNEL = "hibot:new-window";
ipcMain.on(NEW_WINDOW_CHANNEL, (event) => {
  // 只认本应用自己的窗口：这条通道能开出新进程，别让它成为一个通用的开窗口入口
  if (BrowserWindow.fromWebContents(event.sender) === null) return;
  createWindow();
});

/**
 * preload 同步问"我是第几号窗口"。
 *
 * 用同步 IPC（sendSync）是为了渲染器首帧就能把它写进 data-window-id：异步的话
 * 这个属性会晚一帧才出现，任何在那一帧读它的断言都会抖（E2E 用两个窗口的 id 区分页面）。
 */
const WINDOW_ID_CHANNEL = "hibot:window-id";
ipcMain.on(WINDOW_ID_CHANNEL, (event) => {
  event.returnValue = BrowserWindow.fromWebContents(event.sender)?.id ?? null;
});

/** 导出文本的大小上限：对话导出不会超过这个量级，超过就是有人在滥用通道 */
const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

/**
 * 把一段文本存到用户选的位置。
 *
 * 渲染器不能直接碰 fs，也不该自己决定落盘路径（路径由系统保存框选，用户可见）。
 * 只接受纯文本：这个通道不是通用的文件写入口，别让它变成绕过审批的写文件后门。
 */
ipcMain.handle("hibot:save-text", async (_event, input: unknown) => {
  if (typeof input !== "object" || input === null) return { saved: false };
  const record = input as { defaultName?: unknown; content?: unknown };
  if (typeof record.content !== "string" || record.content.length > MAX_EXPORT_BYTES) {
    return { saved: false };
  }
  // 默认文件名里不能带路径分隔符与 Windows 保留字符，否则保存框可能从别处打开
  const raw = typeof record.defaultName === "string" && record.defaultName.trim() !== "" ? record.defaultName : "hibot-export.md";
  const defaultName = raw.replace(/[\\/:*?"<>|]/g, "-");
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: "导出对话",
    defaultPath: defaultName,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (canceled || filePath === undefined || filePath === "") return { saved: false };
  await writeFile(filePath, record.content, "utf8");
  return { saved: true };
});

/**
 * 导出包 / 审计 CSV 的大小上限。
 *
 * 宿主那边导出上限是 50MB，这里留一点余量：JSON 带了缩进，字节数会比紧凑版多一些。
 * 超了直接拒，而不是让 writeFile 去写一个几百 MB 的文件把磁盘占满。
 */
const MAX_EXPORT_FILE_BYTES = 60 * 1024 * 1024;

/**
 * 把导出包 / 审计 CSV 存到用户选的位置。
 *
 * 与 hibot:save-text 只差筛选器与标题——那条是固定的 Markdown「导出对话」。
 * 同样只接受纯文本、路径由系统保存框决定：这个通道不是通用的文件写入口。
 */
ipcMain.handle("hibot:save-export", async (_event, input: unknown) => {
  if (typeof input !== "object" || input === null) return { saved: false };
  const record = input as { defaultName?: unknown; content?: unknown };
  if (typeof record.content !== "string" || record.content.length > MAX_EXPORT_FILE_BYTES) {
    return { saved: false };
  }
  const raw =
    typeof record.defaultName === "string" && record.defaultName.trim() !== ""
      ? record.defaultName
      : "hibot-export.json";
  // 默认文件名里不能带路径分隔符与 Windows 保留字符，否则保存框可能从别处打开
  const defaultName = raw.replace(/[\\/:*?"<>|]/g, "-");
  const csv = defaultName.toLowerCase().endsWith(".csv");
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: csv ? "导出审计" : "导出数据",
    defaultPath: defaultName,
    filters: csv ? [{ name: "CSV", extensions: ["csv"] }] : [{ name: "JSON", extensions: ["json"] }],
  });
  if (canceled || filePath === undefined || filePath === "") return { saved: false };
  await writeFile(filePath, record.content, "utf8");
  return { saved: true };
});

/**
 * 让用户挑一个导入文件，读回文本。
 *
 * 只回文本、不回路径：渲染器拿不到"任意路径可读"的能力，也不需要。
 * 扩展名只认 json，别的文件选中了也解析不出包。
 */
ipcMain.handle("hibot:open-text", async (_event, input: unknown) => {
  const extensions = (() => {
    const raw = (input as { extensions?: unknown } | null)?.extensions;
    if (!Array.isArray(raw)) return ["json"];
    // 只放行字母数字：不解释通配、不解释路径，任何奇怪的输入都退回 json
    const clean = raw
      .filter((item): item is string => typeof item === "string" && /^[a-z0-9]{1,10}$/iu.test(item))
      .slice(0, 4);
    return clean.length > 0 ? clean : ["json"];
  })();
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: "导入数据",
    properties: ["openFile"],
    filters: [{ name: "HiBot 导出包", extensions }],
  });
  const filePath = filePaths[0];
  if (canceled || filePath === undefined) return null;

  // 先看大小再读：几十 MB 的文件读进内存之后才发现太大，白占一次内存
  const info = await stat(filePath);
  if (info.size > MAX_EXPORT_FILE_BYTES) throw new Error("这个文件超过 50MB，不是 HiBot 的导出包能有的体积。");
  return { name: basename(filePath), content: await readFile(filePath, "utf8") };
});

/**
 * 诊断包的大小上限。
 *
 * MAX_EXPORT_BYTES 那 20MB 是**文本导出**的口径（一个会话的 Markdown、一份 JSON 包），
 * 诊断包是二进制 zip：三份日志各截 1MB，加上配置与统计，正常只有几百 KB。
 * 32MB 是"明显不对劲"的界限，超了就不落盘——省一次把磁盘写满的机会。
 */
const MAX_DIAGNOSTICS_BYTES = 32 * 1024 * 1024;

/**
 * 从 Content-Disposition 里取建议文件名。
 *
 * 取不到、或者取出来的东西带路径分隔符（Windows 保留字符）就退回固定名字：
 * 保存框的默认路径不能由响应头随意指定，那等于让宿主决定往哪个目录打开对话框。
 */
function suggestDiagnosticsName(header: string | null): string {
  const match = header === null ? null : /filename="?([^";]+)"?/i.exec(header);
  const raw = match?.[1]?.trim() ?? "";
  const cleaned = raw.replace(/[\\/:*?"<>|]/g, "-");
  return cleaned === "" ? "hibot-diag.zip" : cleaned;
}

/**
 * 导出诊断包：主进程取、主进程存。
 *
 * 为什么整段放在这里而不是渲染器：包是二进制，让渲染器先 arrayBuffer 再传回来
 * 等于在 JS 里搬两趟几 MB 数据，还会顺手给它"读宿主二进制 + 写任意路径"两项能力。
 *
 * 失败必须回原因：宿主命中疑似密钥时回 400，那句"诊断包里有疑似密钥…"是用户能采取
 * 行动的唯一信息（去把日志里那把密钥删掉），换成"导出失败"等于什么都没说。
 */
ipcMain.handle("hibot:save-diagnostics", async () => {
  if (host === undefined) return { saved: false, reason: "宿主还没启动，等应用完全起来再试" };

  const res = await fetch(`${host.origin}/v1/diagnostics`, {
    headers: { authorization: `Bearer ${host.token}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let reason = text;
    try {
      // RFC 9457 的 detail 就是给用户看的那句话；解析失败（反代 HTML 错误页）就用原文
      reason = (JSON.parse(text) as { detail?: string }).detail ?? text;
    } catch {
      reason = text;
    }
    return { saved: false, reason: reason === "" ? `宿主返回 HTTP ${res.status}` : reason };
  }

  // 先看长度再读：声明了超大长度的响应不该先被整个读进内存
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_DIAGNOSTICS_BYTES) {
    return { saved: false, reason: "诊断包超过 32MB，先清掉旧日志再导出" };
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength > MAX_DIAGNOSTICS_BYTES) {
    return { saved: false, reason: "诊断包超过 32MB，先清掉旧日志再导出" };
  }

  const { canceled, filePath } = await dialog.showSaveDialog({
    title: "导出诊断包",
    defaultPath: suggestDiagnosticsName(res.headers.get("content-disposition")),
    filters: [{ name: "ZIP", extensions: ["zip"] }],
  });
  // 用户自己关掉保存框：不是失败，别报一句红的
  if (canceled || filePath === undefined || filePath === "") return { saved: false };
  await writeFile(filePath, bytes);
  return { saved: true, path: filePath };
});

/** 设置面板要的完整状态：偏好 + 系统的自启实际状态（两者可能不一致，见 autostart.ts） */
function prefsSnapshot(): { prefs: UiPrefs; autostart: boolean } {
  const { closeToTray, launchAtLogin, rememberWindow, theme } = uiFile;
  return { prefs: { closeToTray, launchAtLogin, rememberWindow, theme }, autostart: isAutostartEnabled() };
}

ipcMain.handle("hibot:ui-prefs-get", () => prefsSnapshot());

/**
 * 改界面偏好。三项都要立刻生效，所以不重启应用：
 * closeToTray / rememberWindow 直接读 uiFile，setAutostart 直接动系统启动项。
 *
 * 失败必须回传原因：设置面板要把它说出来。静默失败在这里最坏——
 * 用户以为关掉了开机自启，下次开机又冒出来一个窗口。
 */
ipcMain.handle("hibot:ui-prefs-set", (_event, input: unknown) => {
  const patch = pickUiPatch(input);
  let error: string | null = null;

  // 先动系统再写文件：系统拒绝（组策略、商店版限制）时，文件里不该留下一个"已开启"的假记录
  if (patch.launchAtLogin !== undefined) {
    const outcome = setAutostart(patch.launchAtLogin);
    if (!outcome.ok) {
      error = `系统没有接受开机自启设置：${outcome.error}`;
      delete patch.launchAtLogin;
    }
  }

  // 关掉"记住窗口"就顺手抹掉旧矩形：保留旧矩形的话，用户把这个开关关掉再打开，
  // 窗口还是弹在上次的位置，那个开关就等于没关
  if (patch.rememberWindow === false) writeWindowLayout(uiPrefsFile(dataDir), []);

  const written = writeUiPrefs(dataDir, patch);
  if (!written.ok) error = `设置没能保存到磁盘：${written.error}`;

  const previousTheme = uiFile.resolvedTheme;
  uiFile = readUiFile(dataDir, systemTheme());
  if (previousTheme !== uiFile.resolvedTheme) syncTitleBarOverlay();
  return { ok: error === null, error, ...prefsSnapshot() };
});

/**
 * 密钥加解密交给操作系统：Windows 走 DPAPI、macOS 走 Keychain（《05》§3）。
 *
 * 为什么放在外壳而不是宿主里：宿主必须能脱离 Electron 跑（ADR-0002），
 * 所以它只认 `SecretBox` 接口，具体实现由这里注入。
 *
 * safeStorage 在某些 Linux 发行版上不可用（basic_text 无 keyring）。这时退回内存盒：
 * 密钥不落盘，用户每次启动重配——比把明文写进磁盘好。
 */
function createSecretBox(): SecretBox {
  if (!safeStorage.isEncryptionAvailable()) {
    console.warn("[hibot] 系统密钥库不可用，本次运行密钥只存在内存里（重启后需要重新配置）");
    return {
      kind: "memory",
      encrypt: (plain) => plain,
      decrypt: (payload) => payload,
    };
  }
  return {
    kind: "safeStorage",
    encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
    decrypt: (payload) => safeStorage.decryptString(Buffer.from(payload, "base64")),
  };
}

/** boot:quit 只记第一次：before-quit 之后 process exit 还会再进来一次 */
let quitLogged = false;
function logQuit(reason: string): void {
  if (quitLogged) return;
  quitLogged = true;
  startupLog.stage("quit", { reason });
}

/**
 * 托盘四条入口的唯一一份实现。
 *
 * 真实托盘（createTray）与无头下的调试句柄用的是**同一个函数返回的对象**：
 * 如果各写一份，"E2E 调的"和"用户点的"就可能悄悄分叉，而那正是这套用例要防的事。
 */
function createTrayHandlers(): TrayHandlers {
  return {
    // 「打开 HiBot」= 有窗口就把最近那扇叫回来，一扇都没有才新建
    open: () => {
      showMostRecentWindow();
    },
    // 「新建窗口」：多窗口的第一条入口（另一条是渲染器的 Ctrl+Shift+N）
    newWindow: () => {
      createWindow();
    },
    newChat: () => {
      const win = showMostRecentWindow();
      // 渲染器只做"聚焦输入框"：真正新建会话要动会话树（App.tsx），不属于外壳职责
      win?.webContents.send("hibot:focus-composer");
    },
    quit: () => {
      // 不置位的话，下面这个 quit 会被 close 处理器拦成又一次 hide（见 isQuitting）
      isQuitting = true;
      app.quit();
    },
  };
}

/**
 * 无头专用调试句柄（**只在 HIBOT_HEADLESS=1 时存在，不参与真实路径**）。
 *
 * 为什么要有它：无头的两个既定行为让托盘这块一步都走不到——托盘不建（跑测试的机器上
 * 不该堆一排图标），关窗也不拦（Playwright 的 app.close() 靠它退出）。于是
 * 「打开 HiBot」「新建窗口」「新建对话」三条 handler、以及"关一扇 = 收进托盘 → 托盘点打开
 * 再叫回来"这条链路，一直只有代码阅读这一种证据。托盘点不了，但 handler 可以调：
 * E2E 用 app.evaluate 在主进程里调这里，跑的是同一份 createTrayHandlers 产物
 * 和同一个挂在真窗口上的 close 监听器。
 *
 * 真实运行时 headless=false，所以这段代码根本不执行，这个全局属性也不会存在；
 * 也没有任何环境变量能把它造出来（headless 只读一次、固定为测试/CI 专用）。
 */
interface HeadlessDebugHandle {
  /** 托盘菜单的三条入口。quit 刻意不暴露：测试不该真的退出应用 */
  tray: Omit<TrayHandlers, "quit">;
  /**
   * 按产品语义关一次窗（收进托盘），而不是把它关掉。
   * 返回 preventDefault 是否真的被调用、窗口此刻是否已隐藏——这两件事合起来才是"收进托盘"。
   */
  closeToTray(windowId: number): { prevented: boolean; hidden: boolean };
}

if (headless) {
  const trayHandlers = createTrayHandlers();
  const debugHandle: HeadlessDebugHandle = {
    tray: { open: trayHandlers.open, newWindow: trayHandlers.newWindow, newChat: trayHandlers.newChat },
    closeToTray(windowId: number) {
      const win = windows.get(windowId);
      if (win === undefined) throw new Error(`窗口 ${windowId} 已经不在注册表里了`);
      let prevented = false;
      // 只在这一句里按产品语义走（headless 平时一律放行关窗），随后立刻还原
      headlessSkipsCloseIntercept = false;
      try {
        // 真关窗由系统发起，测试里没有"点 ×"这个动作，所以直接把 close 事件派给真窗口。
        // 处理器只用到 event.preventDefault()，事件对象给到这个形状就够。
        win.emit("close", {
          preventDefault: () => {
            prevented = true;
          },
        });
      } finally {
        headlessSkipsCloseIntercept = headless;
      }
      return { prevented, hidden: !win.isVisible() };
    },
  };
  (globalThis as typeof globalThis & { __hibotHeadless?: HeadlessDebugHandle }).__hibotHeadless = debugHandle;
}

/**
 * 首帧之后才做的启动收尾（《07-性能实测报告》§16）。
 *
 * 为什么要有这一批：启动那 400–500ms 里主进程在串行地做宿主启动、读偏好、协议注册、建托盘，
 * 而窗口的第一帧要穿过这一段——§15.5 的对照实验里，主进程同步忙 300ms 就把 doc→FCP
 * 从 288 顶到 460（+172）。下面这几件**对首帧没有任何贡献**，推到首帧之后，首帧就不必等它们。
 *
 * 什么**没**推后（推了会换来更糟的体验）：
 * - `readUiFile`：窗口底色（白闪）、位置记忆、点 × 的行为都必须在 new BrowserWindow 之前定下来；
 * - 深链的首条投递：必须赶在 did-finish-load 之前（见 deliverDeepLink）；
 * - 宿主启动：渲染器要靠 host.origin/token 才连得上，那是"可交互"的前提。
 *
 * 时机怎么选：`ready-to-show` 是主进程能拿到的最晚的"已经画过一帧"信号（挂在
 * DidFirstVisuallyNonEmptyPaint 上），比 did-finish-load 晚得多——后者在 defer 脚本跑完就发，
 * 那时首帧还没画，把活挪过去等于没挪。实测它落在 FCP 前约 120–150ms（见 §16 的表）。
 * 定时器只是兜底（见 scheduleDeferredStartup），不是主路径。
 */
let deferredStartupDone = false;

/** 兜底时机：首帧信号永远不来时，这批工作最迟在这之后跑 */
const DEFERRED_FALLBACK_MS = 2000;

type DeferredReason = "first-paint" | "fallback-timer";

function runDeferredStartup(reason: DeferredReason): void {
  // 已经在退出就别再建托盘了：那会留下一个"幽灵图标"（见 will-quit 里为什么 destroy）
  if (deferredStartupDone || isQuitting) return;
  deferredStartupDone = true;
  const started = Date.now();
  // 这一行是给测量脚本的：证明这批工作确实落在首帧之后（e2e/lcp.spec.ts 的 procToDeferStartMs）
  startupLog.stage("defer", { reason });

  // 开机自启的实际状态要问系统（注册表）：只有设置面板和启动日志要它，晚读没有代价。
  // 从 boot:uiPrefs 拆成自己一行，是因为它原本被夹在"建窗口之前"那条路径上。
  startupLog.stage("autostart", { autostart: isAutostartEnabled() });

  // 注册失败只在日志里留一行（见 registerDeepLinkProtocol），不影响启动。
  // 显式 --register-protocol 已经在建窗口前同步做过一次，这里不再重复。
  if (!headless && !shouldRegisterProtocol) registerDeepLinkProtocol();

  // 托盘与无头模式互斥：跑测试的机器上不该堆一排图标。
  // 创建失败 createTray 自己吞成 warn 返回 null，应用照常跑——只是关窗后没有回去的入口。
  if (!headless) {
    tray = createTray(createTrayHandlers());
    startupLog.stage("tray", { ok: tray !== null });
  }

  startupLog.stage("deferDone", { ms: Date.now() - started });
}

/**
 * 把 runDeferredStartup 挂到"首帧之后"，并留一条兜底。
 *
 * ready-to-show 不会在没画的情况下发（--hidden 自启、渲染器崩了、无头下产帧被压得很慢），
 * 那时兜底定时器保证这批工作照样完成——托盘是"关窗之后唯一能找回应用"的东西，
 * 不能因为首帧信号没来就永远不存在。
 *
 * ponytail: 这批活仍落在 FCP 之前约 120–150ms（ready-to-show 挂的是"首次非空绘制"，比 FCP 早），
 * 那一刻主进程占用 12–13ms。再往后挪只能靠一段猜出来的延时，换回 5–7ms 首帧（噪声 ±20ms 以内），
 * 不值；《07》§16 有数。
 */
function scheduleDeferredStartup(win: BrowserWindow | undefined): void {
  if (win !== undefined && !win.isDestroyed()) {
    win.once("ready-to-show", () => {
      runDeferredStartup("first-paint");
    });
  }
  const timer = setTimeout(() => {
    runDeferredStartup("fallback-timer");
  }, DEFERRED_FALLBACK_MS);
  // 别让这个定时器把进程留活：退出时它多半还没到点，不该拖住退出
  timer.unref();
}

// 单实例：第二次启动时激活已有窗口，而不是静默退出（AnyModelBot #71 的教训）
const gotLock = app.requestSingleInstanceLock();
startupLog.stage("singleInstance", { acquired: gotLock });
if (!gotLock) {
  // 第二次启动：不静默退出。带 --diagnose-startup 时把日志路径直接弹给用户
  logQuit("single-instance");
  if (process.argv.includes("--diagnose-startup")) {
    dialog.showErrorBox(
      "HiBot 启动诊断",
      `没有拿到单实例锁（可能已经有一个 HiBot 在运行）。\n启动日志：${startupLog.file}`,
    );
  }
  app.quit();
} else {
  /*
   * 第二次启动：带深链就跳过去，没带就只是把窗口叫回来。
   *
   * argv 是命令行原文（Windows 上系统就是用参数把 hibot://... 交给我们的），
   * 解析放 deep-link.ts 里做——它是外部输入，不认识的路径一律当没有。
   */
  app.on("second-instance", (_event, argv) => {
    const target = findDeepLink(argv);
    if (target !== null) {
      deliverDeepLink(target);
      return;
    }
    // 第二次启动要能把"收进托盘"的窗口叫回来，所以走 showMostRecentWindow 而不是 focus：
    // 它同时处理隐藏、最小化、以及一扇都不剩时重建
    showMostRecentWindow();
  });

  // macOS 的深链不走 argv，走 open-url（可能发生在 ready 之前，deliverDeepLink 会攒着）
  app.on("open-url", (event, url) => {
    event.preventDefault();
    const target = parseDeepLink(url);
    if (target !== null) deliverDeepLink(target);
  });

  void app.whenReady().then(async () => {
    startupLog.stage("ready");
    try {
      host = await startHost(
        createHostStartOptions({
          // 真实版本必须注入：不传的话 /v1/update/* 的 current 永远是 startHost 默认的 0.1.0
          version: app.getVersion(),
          secretBox: createSecretBox(),
          applyUpdate: applyUpdateNow,
        }),
      );
      startupLog.stage("host", { ok: true, origin: host.origin });
    } catch (error) {
      startupLog.stage("host", {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      logQuit("host-start-failed");
      throw error;
    }
    // 先读偏好再建窗口：底色与窗口位置都必须在 new BrowserWindow 之前定下来
    uiFile = readUiFile(dataDir, systemTheme());
    startupLog.stage("uiPrefs", {
      theme: uiFile.theme,
      resolvedTheme: uiFile.resolvedTheme,
      closeToTray: uiFile.closeToTray,
      rememberWindow: uiFile.rememberWindow,
    });
    /*
     * --register-protocol：显式要求验一次注册时**不推后**。
     * 这条路径的意义就是"有人手工跑一次、当场把结论写进日志与注册表"，把它挪到首帧之后
     * 只会让这唯一的人工验证更难判读；它也不在正常启动路径上，省下的毫秒没人享受。
     *
     * 正常启动里的注册推到首帧之后（见 runDeferredStartup）：它只影响"从别处点链接进来"，
     * 与本次启动的首帧无关。无头（E2E / 截图）时两条路径都不注册——测试不该改这台机器的注册表。
     */
    if (shouldRegisterProtocol) registerDeepLinkProtocol();

    const firstWindow = createWindow();
    nativeTheme.on("updated", () => {
      if (uiFile.theme !== "system" || uiFile.resolvedTheme === systemTheme()) return;
      uiFile.resolvedTheme = systemTheme();
      syncTitleBarOverlay();
    });
    startupLog.stage("window");

    /*
     * 首启就带深链：双击 hibot:// 时系统会把 URL 当参数启动我们。
     * 放在 createWindow 之后：窗口刚建好还没加载完，deliverDeepLink 会先攒着，
     * 等 did-finish-load 再发。
     *
     * **注释别写成"否则渲染器还没挂监听，第一条深链必然丢"**——实测不成立：
     * 这一版 Electron 里发早了的 IPC 仍会落到后面提交的文档上（见
     * e2e/deep-link-pending.spec.ts 的反例注释）。攒着仍然是对的（时序确定、可断言），
     * 但"不攒就一定丢"这句话是猜的，不是测出来的。
     */
    const coldStartTarget = pendingDeepLink ?? findDeepLink(process.argv);
    if (coldStartTarget !== null) deliverDeepLink(coldStartTarget);

    // 托盘不再在这里建：它对首帧没有贡献，挪到首帧之后（见 runDeferredStartup）
    scheduleDeferredStartup(firstWindow);

    app.on("activate", () => {
      showMostRecentWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    // 硬约束：置位之后 close 一律放行。没有这一句，"退出"只会把窗口藏起来
    // （Quit 变成 Hide），而 E2E 的 app.close() 会一直等到超时。
    isQuitting = true;
    saveWindowState();
    logQuit("before-quit");
    void host?.close();
  });

  app.on("will-quit", () => {
    // 不显式销毁的话，Windows 上会留下一块"幽灵图标"：鼠标划过去才消失，
    // 用户以为是没退干净（这正是"点 × 之后到底退没退"的疑问来源之一）
    tray?.destroy();
    tray = null;
  });
}

process.on("exit", () => {
  logQuit("process-exit");
  startupLog.close();
});
