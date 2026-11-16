import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserWindow, app, dialog, ipcMain, safeStorage, shell } from "electron";
import { startHost, type HostHandle, type SecretBox } from "@hibot/host";
import { createStartupLog } from "./startup-log.js";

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

/**
 * 把 { origin, token } 安全地交给渲染器。
 * 不走 argv（会被其它进程看到），走 preload 的 additionalArguments + contextBridge。
 */
function bootstrapArgs(): string[] {
  if (!host) return [];
  return [`--hibot-origin=${host.origin}`, `--hibot-token=${host.token}`];
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    // 720：左栏收到 720 以下会退化成抽屉（见渲染器 styles/99-responsive.css），
    // 再窄对话区就只剩一列字，不如让用户去用抽屉。150% 缩放下 720 物理像素 ≈ 480 CSS 像素，
    // 抽屉 264 + 输入框仍然放得下，这是能用的下限。
    minWidth: 720,
    minHeight: 600,
    show: false,
    // 暖灰底（ADR-0006），避免首帧白闪
    backgroundColor: "#faf7f5",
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

  // 自动化测试与截图时不要把窗口弹到用户脸上：页面照常渲染，Playwright 也能截图，
  // 只是不 show()。人在这台机器上干别的时，跑一次 E2E 不该抢焦点。
  const headless = process.env.HIBOT_HEADLESS === "1";
  if (!headless) mainWindow.once("ready-to-show", () => mainWindow?.show());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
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
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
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
    createWindow();
    startupLog.stage("window");

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    logQuit("before-quit");
    void host?.close();
  });
}

process.on("exit", () => {
  logQuit("process-exit");
  startupLog.close();
});
