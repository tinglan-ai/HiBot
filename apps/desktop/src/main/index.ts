import { writeSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { BrowserWindow, app, dialog, ipcMain, safeStorage, screen, shell } from "electron";
import { startHost, type HostHandle, type SecretBox } from "@hibot/host";
import {
  DEEP_LINK_CHANNEL,
  DEEP_LINK_PROTOCOL,
  describeRegistration,
  findDeepLink,
  parseDeepLink,
  type DeepLinkTarget,
} from "./deep-link.js";
import { createStartupLog } from "./startup-log.js";
import { AUTOSTART_ARG, isAutostartEnabled, setAutostart } from "./autostart.js";
import { createTray } from "./tray.js";
import {
  DEFAULT_UI_PREFS,
  WINDOW_BACKGROUND,
  pickUiPatch,
  readUiFile,
  writeUiPrefs,
  writeWindowState,
  type UiFile,
  type UiPrefs,
} from "./ui-prefs.js";
import { MIN_HEIGHT, MIN_WIDTH, clampToVisibleScreen, type DisplayLike } from "./window-state.js";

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
let mainWindow: BrowserWindow | undefined;
/** 托盘对象必须留一个引用：交给 GC 之后图标会自己消失 */
let tray: Electron.Tray | null = null;

/**
 * 界面偏好（关闭行为、窗口记忆、底色）的当前值。
 * ready 之前是默认值，ready 之后从 ui.json 读；每次写入都整体重读，内存里不维护第二份副本。
 */
let uiFile: UiFile = { ...DEFAULT_UI_PREFS, window: null };

/**
 * 真的在退出了。
 *
 * before-quit 里置位，close 处理器据此放行——否则 app.quit() 会被"收进托盘"的逻辑
 * 拦成 hide()，退出菜单点了没反应，E2E 的 app.close() 也会一直挂到超时。
 */
let isQuitting = false;

/** 自启启动时的第一扇窗不显示；之后的窗口（用户点托盘、activate）照常弹出来 */
let pendingHiddenStart = startHidden;

/**
 * 把 { origin, token } 安全地交给渲染器。
 * 不走 argv（会被其它进程看到），走 preload 的 additionalArguments + contextBridge。
 */
function bootstrapArgs(): string[] {
  if (!host) return [];
  return [`--hibot-origin=${host.origin}`, `--hibot-token=${host.token}`];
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
 */
function saveWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!uiFile.rememberWindow) return;
  const bounds = mainWindow.getNormalBounds();
  writeWindowState(dataDir, { ...bounds, maximized: mainWindow.isMaximized() });
}

/** 把窗口拎到眼前：隐藏、最小化、已经关掉三种情况都要能叫回来 */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * 窗口还没加载完时先攒着的深链目标（HIB-148）。
 *
 * 攒着的原因：主进程在 did-finish-load 之前发过去的消息落在空文档上，
 * 渲染器一侧根本没挂监听。首启就带 hibot://... 时这是**必然**发生的时序。
 */
let pendingDeepLink: DeepLinkTarget | null = null;

/**
 * 把深链送到渲染器：能叫到前台、坏了也不影响审批。
 *
 * 窗口不在（被关掉）时 showMainWindow 会重建一个，重建的窗口加载完再补发，
 * 所以"点链接 → 应用起来 → 落在需要你面板"这条路径不依赖窗口是否已存在。
 */
function deliverDeepLink(target: DeepLinkTarget): void {
  // macOS 的 open-url 可能早于 ready：那时候连 BrowserWindow 都还不能建
  if (!app.isReady()) {
    pendingDeepLink = target;
    return;
  }
  showMainWindow();
  const contents = mainWindow?.webContents;
  if (contents === undefined || contents.isLoadingMainFrame()) {
    pendingDeepLink = target;
    return;
  }
  contents.send(DEEP_LINK_CHANNEL, target);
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

function createWindow(): void {
  // 记忆优先：先算出"一定看得见"的矩形，再交给 BrowserWindow。窗口一旦以屏幕外的坐标创建，
  // 用户拿不到它，只能杀进程——P-01 里"双击没反应"就是这个样子。
  const restored = clampToVisibleScreen(uiFile.rememberWindow ? uiFile.window : null, displayList());

  mainWindow = new BrowserWindow({
    x: restored.x,
    y: restored.y,
    width: restored.width,
    height: restored.height,
    // 720/600：左栏收到 720 以下会退化成抽屉（见渲染器 styles/99-responsive.css），
    // 再窄对话区就只剩一列字，不如让用户去用抽屉。150% 缩放下 720 物理像素 ≈ 480 CSS 像素，
    // 抽屉 264 + 输入框仍然放得下，这是能用的下限。
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    // 冷启动底色：深色主题下这一帧是用户在 CSS 落地前唯一看到的东西，
    // 写死浅色就会闪白（M2 上一轮记下的缺陷）。值来自 ui.json，见 ui-prefs.ts。
    backgroundColor: WINDOW_BACKGROUND[uiFile.theme],
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 窗口最小化时 Chromium 默认会节流渲染，流式 token 会停住。
      // 这是个"开着不关"的工具，最小化时回合还在跑，不该被节流。
      backgroundThrottling: false,
      additionalArguments: bootstrapArgs(),
    },
  });

  if (restored.maximized) mainWindow.maximize();

  // 自启带 --hidden 时第一扇窗只进托盘；无头模式（E2E/截图）也不弹窗，但页面照常渲染
  const showNow = !headless && !pendingHiddenStart;
  pendingHiddenStart = false;
  if (showNow) mainWindow.once("ready-to-show", () => mainWindow?.show());

  /*
   * 点 × 的语义：收进托盘（默认）或直接退出。
   *
   * saveWindowState 放在拦截之前：托盘常驻时窗口几乎不会真的 close，
   * 等到退出那一刻再记，记住的是"上次隐藏时的位置"，托盘里放一夜就过期了。
   */
  mainWindow.on("close", (event) => {
    saveWindowState();
    // 无头模式不拦截：Playwright 的 app.close() 靠这条路径退出
    if (headless || isQuitting || !uiFile.closeToTray) {
      mainWindow = undefined;
      return;
    }
    event.preventDefault();
    mainWindow?.hide();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  // 页面就绪后补发攒下的深链（首启带链接、或窗口被关掉后又被链接唤起）
  mainWindow.webContents.on("did-finish-load", () => {
    const target = pendingDeepLink;
    pendingDeepLink = null;
    if (target !== null) mainWindow?.webContents.send(DEEP_LINK_CHANNEL, target);
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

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

  if (patch.rememberWindow === false) writeWindowState(dataDir, null);

  const written = writeUiPrefs(dataDir, patch);
  if (!written.ok) error = `设置没能保存到磁盘：${written.error}`;

  uiFile = readUiFile(dataDir);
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
    // 第二次启动要能把"收进托盘"的窗口叫回来，所以走 showMainWindow 而不是 focus
    showMainWindow();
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
      host = await startHost({ secretBox: createSecretBox() });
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
    uiFile = readUiFile(dataDir);
    startupLog.stage("uiPrefs", {
      theme: uiFile.theme,
      closeToTray: uiFile.closeToTray,
      rememberWindow: uiFile.rememberWindow,
      autostart: isAutostartEnabled(),
    });
    // 注册 hibot:// 是"锦上添花"：失败只在日志里留一行，不影响启动。
    // 无头（E2E / 截图）时不注册——测试不该去改这台机器的注册表；
    // --register-protocol 是例外：那不是测试替用户决定，是有人明确要求验一次注册。
    if (!headless || shouldRegisterProtocol) registerDeepLinkProtocol();

    createWindow();
    startupLog.stage("window");

    /*
     * 首启就带深链：双击 hibot:// 时系统会把 URL 当参数启动我们。
     * 放在 createWindow 之后：窗口刚建好还没加载完，deliverDeepLink 会先攒着，
     * 等 did-finish-load 再发（否则渲染器还没挂监听，第一条深链必然丢）。
     */
    const coldStartTarget = pendingDeepLink ?? findDeepLink(process.argv);
    if (coldStartTarget !== null) deliverDeepLink(coldStartTarget);

    // 托盘与无头模式互斥：跑测试的机器上不该堆一排图标
    if (!headless) {
      tray = createTray({
        open: () => showMainWindow(),
        newChat: () => {
          showMainWindow();
          // 渲染器只做"聚焦输入框"：真正新建会话要动会话树（App.tsx），不属于外壳职责
          mainWindow?.webContents.send("hibot:focus-composer");
        },
        quit: () => {
          // 不置位的话，下面这个 quit 会被 close 处理器拦成又一次 hide（见 isQuitting）
          isQuitting = true;
          app.quit();
        },
      });
      startupLog.stage("tray", { ok: tray !== null });
    }

    app.on("activate", () => {
      showMainWindow();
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
