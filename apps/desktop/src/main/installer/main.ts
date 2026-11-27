import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BrowserWindow, app, dialog, ipcMain, shell } from "electron";
import {
  autostartRegistryValue,
  inspectTarget,
  listSourceFiles,
  runInstall,
  totalBytes,
  uninstallRegistryValues,
  type InstallProgress,
} from "./install.js";

/**
 * 安装器主进程。
 *
 * 它由 Setup.exe（7z 自解压壳）解压后带 --install-mode 启动，**不进入主程序**：
 * 不起宿主、不建托盘、不抢单实例锁。装完之后由它启动真正的 HiBot。
 *
 * 为什么把界面做成自绘窗口而不是 NSIS 向导：Win32 对话框换不掉控件样式，
 * 而这个产品对"第一印象"有要求（见交接文档与安装器设计说明）。
 */

const execFileAsync = promisify(execFile);

const isPackaged = app.isPackaged;

/**
 * 待复制的源目录。
 *
 * 打包后 app.getAppPath() 是 <解压目录>\resources\app.asar，
 * 往上两层就是 SFX 解压出来的根目录（HiBot.exe 所在处）。
 * 开发期没有这个结构，退化成仓库里的 dist/win-unpacked 方便调试。
 */
function sourceDir(): string {
  const appPath = app.getAppPath();
  if (isPackaged) return dirname(dirname(appPath));
  return join(appPath, "dist", "win-unpacked");
}

function defaultTargetDir(): string {
  const localAppData = process.env.LOCALAPPDATA ?? process.env.USERPROFILE ?? ".";
  return join(localAppData, "Programs", "HiBot");
}

function startMenuPrograms(): string {
  const appData = process.env.APPDATA ?? process.env.USERPROFILE ?? ".";
  return join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
}

function desktopDir(): string {
  return app.getPath("desktop");
}

/** 写一条注册表值。失败不抛：卸载信息写不进去不该让整个安装失败 */
async function regAdd(key: string, name: string, value: string): Promise<boolean> {
  try {
    await execFileAsync("reg", ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], {
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function send(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, payload);
}

/** 安装进度广播。提出来是因为它不捕获任何闭包变量，放在 handler 里每次都要重建一次 */
function reportProgress(progress: InstallProgress): void {
  send("installer:progress", progress);
}

let installedExe: string | null = null;

export async function runInstaller(): Promise<void> {
  // 安装器不需要 GPU、不需要多进程沙箱里的那些能力
  app.setAppUserModelId("com.hibot.installer");
  app.disableHardwareAcceleration();

  await app.whenReady();

  const win = new BrowserWindow({
    width: 760,
    height: 560,
    // 无边框 + 不可缩放：整个窗口都是我们画的内容，没有系统标题栏
    frame: false,
    resizable: false,
    maximizable: false,
    backgroundColor: "#130e0c",
    show: false,
    webPreferences: {
      preload: join(__dirname, "../preload/installer.js"),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.once("ready-to-show", () => win.show());
  await win.loadFile(join(__dirname, "../renderer/installer.html"));

  ipcMain.handle("installer:info", async () => {
    // 真实体积：界面上写"需要多少空间"的数字必须来自这次要复制的文件本身
    const files = await listSourceFiles(sourceDir(), "");
    const bytes = await totalBytes(files);
    return {
      version: app.getVersion(),
      defaultDir: defaultTargetDir(),
      sourceDir: sourceDir(),
      installSizeBytes: bytes,
    };
  });

  ipcMain.handle("installer:pick-dir", async () => {
    const result = await dialog.showOpenDialog(win, {
      title: "选择安装位置",
      defaultPath: defaultTargetDir(),
      properties: ["openDirectory", "createDirectory"],
      buttonLabel: "选这里",
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle("installer:check-dir", async (_event, targetDir: string) => {
    return await inspectTarget(targetDir);
  });

  ipcMain.handle(
    "installer:start",
    async (
      _event,
      options: {
        targetDir: string;
        createDesktopShortcut: boolean;
        createStartMenuShortcut: boolean;
        autostart: boolean;
      },
    ) => {
      const progress = reportProgress;
      try {
        const result = await runInstall(
          {
            sourceDir: sourceDir(),
            targetDir: options.targetDir,
            createDesktopShortcut: options.createDesktopShortcut,
            createStartMenuShortcut: options.createStartMenuShortcut,
            autostart: options.autostart,
            desktopDir: desktopDir(),
            startMenuDir: startMenuPrograms(),
            appData: process.env.APPDATA ?? "",
          },
          progress,
        );

        // 快捷方式放在复制之后：指向的文件必须已经存在
        const exe = result.exePath;

        /*
         * 自动化测试开关：E2E 每跑一次就往用户的桌面和注册表里写东西，跑十几次之后
         * 这台机器就脏了。设了这个变量就只做"复制文件"，系统集成一律跳过。
         * 和 HIBOT_HEADLESS 同一类东西：只给测试用，产品路径永远走下面那段。
         */
        const skipSystem = process.env.HIBOT_INSTALLER_NO_SYSTEM === "1";

        if (!skipSystem) {
          const shortcut = { target: exe, icon: exe, iconIndex: 0, description: "HiBot" };
          if (options.createDesktopShortcut) {
            shell.writeShortcutLink(join(desktopDir(), "HiBot.lnk"), "create", shortcut);
          }
          if (options.createStartMenuShortcut) {
            const folder = join(startMenuPrograms(), "HiBot");
            try {
              await execFileAsync("cmd", ["/c", "mkdir", folder], { windowsHide: true });
            } catch {
              // 目录已存在就算了
            }
            shell.writeShortcutLink(join(folder, "HiBot.lnk"), "create", shortcut);
          }

          // 卸载信息：让"设置 → 应用"里能看到 HiBot 并能卸掉
          const uninstall = uninstallRegistryValues({
            targetDir: result.targetDir,
            exePath: exe,
            version: app.getVersion(),
            appData: process.env.APPDATA ?? "",
          });
          for (const [name, value] of uninstall.values) {
            await regAdd(uninstall.key, name, value);
          }

          if (options.autostart) {
            const auto = autostartRegistryValue(exe);
            await regAdd(auto.key, auto.name, auto.value);
          }
        }

        installedExe = exe;
        return { ok: true as const, targetDir: result.targetDir, exePath: exe };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // Windows 上最常见的两种：目标目录里的程序正在运行（EBUSY）、磁盘满（ENOSPC）
        const friendly = /EBUSY|EPERM|EACCES/i.test(detail)
          ? `有文件写不进去，通常是因为 HiBot 还开着。先关掉它再试。（${detail}）`
          : detail;
        return { ok: false as const, detail: friendly };
      }
    },
  );

  ipcMain.handle("installer:launch", async () => {
    if (installedExe !== null) await shell.openPath(installedExe);
    app.quit();
  });

  ipcMain.handle("installer:minimize", () => {
    win.minimize();
  });

  ipcMain.handle("installer:close", () => {
    app.quit();
  });

  app.on("window-all-closed", () => app.quit());
}
