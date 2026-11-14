import { join } from "node:path";
import { BrowserWindow, app, safeStorage, shell } from "electron";
import { startHost, type HostHandle, type SecretBox } from "@hibot/host";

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
    host = await startHost({ secretBox: createSecretBox() });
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
