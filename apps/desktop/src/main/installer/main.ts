import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BrowserWindow, app, dialog, ipcMain, shell } from "electron";
import { clearPending, readPending, type PendingUpdate } from "@hibot/host";
import {
  autostartRegistryValue,
  inspectTarget,
  listSourceFiles,
  runInstall,
  totalBytes,
  uninstallRegistryValues,
  type InstallProgress,
} from "./install.js";
import {
  assertInstalledLayout,
  removeShortcutsAndSize,
  selfDeleteScript,
  shortcutPaths,
  writeSelfDeleteScript,
} from "./uninstall.js";
import { waitForProcessExit } from "./update.js";
import { createStartupLog } from "../startup-log.js";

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

/**
 * 用户数据目录：和主程序 src/main/app.ts 用的是同一个位置。
 *
 * HIBOT_HOME 必须认：主程序认了它，安装器不认的话，静默更新会在另一个目录里
 * 找不到待装标记——用户点完"立即更新"什么都不会发生，而且没有任何报错。
 */
function dataHome(): string {
  const override = process.env.HIBOT_HOME;
  if (override !== undefined && override.trim() !== "") return override;
  return join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".hibot");
}

/** 删注册表项。不存在也算成功——目标状态是"没有它"，不是"刚删过它" */
async function regDelete(key: string): Promise<boolean> {
  try {
    await execFileAsync("reg", ["delete", key, "/f"], { windowsHide: true });
  } catch {
    // 不存在就正好
  }
  return true;
}

async function regDeleteValue(key: string, name: string): Promise<boolean> {
  try {
    await execFileAsync("reg", ["delete", key, "/v", name, "/f"], { windowsHide: true });
  } catch {
    // 不存在就正好
  }
  return true;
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

/**
 * 等旧进程退出的上限。
 *
 * 用户点完"立即更新"完全可能又去回了两句话。60 秒到点就放弃并明说原因——
 * 无界面地干等 5 分钟，用户只会以为更新把程序装没了。
 */
const MAIN_EXIT_TIMEOUT_MS = 60_000;

const installerStartupLog = createStartupLog();
let installerCrashHandled = false;
function handleInstallerCrash(kind: "uncaughtException" | "unhandledRejection", reason: unknown): void {
  if (installerCrashHandled) return;
  installerCrashHandled = true;
  const error = reason instanceof Error ? reason : new Error(String(reason));
  installerStartupLog.stage("crash", { kind, message: error.message, stack: error.stack ?? "" });
  console.error("[hibot] installer crashed", error);
  app.exit(1);
}

process.on("uncaughtException", (error) => handleInstallerCrash("uncaughtException", error));
process.on("unhandledRejection", (reason) => handleInstallerCrash("unhandledRejection", reason));
process.on("exit", () => installerStartupLog.close());

export async function runInstaller(config: { uninstall?: boolean } = {}): Promise<void> {
  const uninstallMode = config.uninstall === true;
  let pendingRead = false;

  try {

    /*
     * 静默更新：主程序在数据目录里留了一张待装单。
     *
     * 这条分支必须**排在最前面**，也不能被卸载模式认领——"从设置里点卸载"
     * 绝不该被理解成一次更新。装完之后这张单子会被删掉，所以用户下次自己
     * 双击安装包，看到的仍然是正常的安装界面。
     */
    if (!uninstallMode) {
      pendingRead = true;
      const pending = await readPending(dataHome());
      if (pending !== null) {
        await runSilentUpdate(pending);
        return;
      }
    }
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
        // 同 app.ts：以 app.getAppPath() 为基准，不依赖 __dirname 的层级
        preload: join(app.getAppPath(), "out", "preload", "installer.js"),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    win.once("ready-to-show", () => win.show());
    await win.loadFile(join(app.getAppPath(), "out", "renderer", "installer.html"));

    ipcMain.handle("installer:info", async () => {
      // 真实体积：界面上写"需要多少空间"的数字必须来自这次要复制的文件本身
      const files = await listSourceFiles(sourceDir(), "");
      const bytes = await totalBytes(files);
      return {
        mode: uninstallMode ? ("uninstall" as const) : ("install" as const),
        version: app.getVersion(),
        defaultDir: defaultTargetDir(),
        sourceDir: sourceDir(),
        installSizeBytes: bytes,
        /** 卸载屏要显示的：装在哪、数据在哪（数据默认不删） */
        dataDir: dataHome(),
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

    /**
     * 卸载。
     *
     * 顺序有讲究：先做安全检查（认不认得这个目录），再删快捷方式与注册表，
     * 最后把程序目录交给延时脚本——正在运行的 exe 删不掉自己，硬删只会留下半个目录。
     */
    ipcMain.handle("installer:uninstall", async (_event, options: { deleteData: boolean }) => {
      const dir = sourceDir();
      try {
        await assertInstalledLayout(dir);
      } catch (error) {
        return {
          ok: false as const,
          detail: error instanceof Error ? error.message : "这个目录不能卸载。",
        };
      }

      const paths = shortcutPaths({ desktopDir: desktopDir(), startMenuDir: startMenuPrograms() });
      await removeShortcutsAndSize({
        installDir: dir,
        exePath: join(dir, "HiBot.exe"),
        desktopShortcut: paths.desktop,
        startMenuDir: join(startMenuPrograms(), "HiBot"),
      });

      // 卸载项与自启项都清掉，否则"应用"列表里会留下一条点不动的记录
      await regDelete("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HiBot");
      await regDeleteValue("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "HiBot");

      // 程序文件与（可选的）用户数据交给退出后执行的脚本
      const script = selfDeleteScript(dir, options.deleteData ? dataHome() : null);
      const scriptPath = await writeSelfDeleteScript(script);
      spawn("cmd.exe", ["/c", scriptPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();

      return { ok: true as const, installDir: dir, deletesData: options.deleteData };
    });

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
  } catch (error) {
    if (pendingRead) {
      try {
        await clearPending(dataHome());
      } catch {
        // Best effort cleanup only.
      }
    }
    const detail = error instanceof Error ? error.message : String(error);
    installerStartupLog.stage("crash", {
      kind: "installer-startup",
      message: detail,
      stack: error instanceof Error ? error.stack ?? "" : "",
    });
    dialog.showErrorBox("HiBot 安装器启动失败", `${detail}\n\n启动日志：${installerStartupLog.file}`);
    app.exit(1);
  }
}

/**
 * 静默更新：不建窗口，等旧进程退出后原地覆盖，再拉起新版本。
 *
 * 为什么用"待装单"而不是命令行参数：安装器是从 7z 自解压壳里带固定参数启动的
 * （那条参数在我们第一次打安装包时就被写死在 SFX 配置里），壳不会把它收到的
 * 命令行透传下去。所以"这次要不要静默"只能靠磁盘上的状态判断，不能靠参数。
 *
 * 失败必须让用户看见：Update.exe 静默干了半小时然后什么都没发生，比报错更难排查。
 * 所以失败会弹一个系统错误框，并且清掉待装单——否则用户下次双击安装包
 * 会再走一遍这条失败路径，而他以为自己在正常安装。
 */
async function runSilentUpdate(pending: PendingUpdate): Promise<void> {
  await app.whenReady();

  // 与安装界面同一个开关：E2E 不该改这台机器的注册表，也不该拉起第二个 HiBot
  const skipSystem = process.env.HIBOT_INSTALLER_NO_SYSTEM === "1";

  let failure: string | null = null;
  try {
    const target = join(pending.installDir, "HiBot.exe");
    if (!existsSync(target)) {
      // 装到一个没有 HiBot.exe 的目录 = 在用户机器上凭空复制一份程序，必须拦住
      throw new Error(`安装目录里没有 HiBot.exe：${pending.installDir}`);
    }

    const waited = await waitForProcessExit(pending.pid, MAIN_EXIT_TIMEOUT_MS);
    if (!waited.exited) {
      throw new Error(
        `等了 ${Math.round(MAIN_EXIT_TIMEOUT_MS / 1000)} 秒，HiBot 还没退出（可能卡在关窗确认上）`,
      );
    }
    // 进程退出与文件句柄释放之间有几毫秒：不等这一下，覆盖时会偶发 EBUSY
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 600);
    });

    const result = await runInstall(
      {
        sourceDir: sourceDir(),
        targetDir: pending.installDir,
        createDesktopShortcut: false,
        createStartMenuShortcut: false,
        autostart: false,
        desktopDir: desktopDir(),
        startMenuDir: startMenuPrograms(),
        appData: process.env.APPDATA ?? "",
      },
      // 静默模式没有界面可画。回调留着是因为 runInstall 的签名要求它，
      // 而"传一个空函数"比"给 runInstall 加一个可选参数"少一条分支
      () => undefined,
    );

    if (!skipSystem) {
      // 版本号要跟着升：设置 → 应用 里还显示旧版本，等于告诉用户没更新
      const uninstall = uninstallRegistryValues({
        targetDir: result.targetDir,
        exePath: result.exePath,
        version: app.getVersion(),
        appData: process.env.APPDATA ?? "",
      });
      for (const [name, value] of uninstall.values) {
        await regAdd(uninstall.key, name, value);
      }
    }

    await clearPending(dataHome());
    if (!skipSystem) {
      const child = spawn(result.exePath, [], { detached: true, stdio: "ignore" });
      child.once("error", (error) => {
        const detail = error instanceof Error ? error.message : String(error);
        installerStartupLog.stage("crash", {
          kind: "update-restart",
          message: detail,
          stack: error instanceof Error ? error.stack ?? "" : "",
        });
        dialog.showErrorBox("HiBot 更新完成但启动失败", detail);
      });
      child.unref();
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  if (failure !== null) {
    await clearPending(dataHome());
    dialog.showErrorBox(
      "更新没装成",
      `${failure}\n\n你现在还是旧版本。可以再试一次，或者手动运行下载好的安装包。`,
    );
  }
  app.exit(failure === null ? 0 : 1);
}
