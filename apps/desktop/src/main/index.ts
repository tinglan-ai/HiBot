import { join } from "node:path";
import { BrowserWindow, app, shell } from "electron";
import { startHost, type HostHandle } from "@hibot/host";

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
    minWidth: 960,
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
      additionalArguments: bootstrapArgs(),
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());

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

// 单实例：第二次启动时激活已有窗口，而不是静默退出（AnyModelBot #71 的教训）
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  void app.whenReady().then(async () => {
    host = await startHost();
    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    void host?.close();
  });
}
