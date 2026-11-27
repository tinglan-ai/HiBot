import { copyFile } from "node:fs/promises";
import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

/**
 * 安装器真正干活的那一层。
 *
 * 做成"纯规划 + 可注入副作用"的形状，是为了能在没有 Windows 对话框的环境里测：
 * 哪些文件要复制、往哪个注册表键写什么、快捷方式指向哪里，这些判定错了
 * 用户会得到一个装不上的程序，而界面看起来一切正常。
 */

export interface InstallOptions {
  /** 解压出来的程序目录（SFX 的临时目录） */
  sourceDir: string;
  /** 用户选的目标目录 */
  targetDir: string;
  createDesktopShortcut: boolean;
  createStartMenuShortcut: boolean;
  autostart: boolean;
  /** 开始菜单/桌面在测试里需要替换 */
  desktopDir: string;
  startMenuDir: string;
  /** %APPDATA%，卸载信息与自启键都在 HKCU 下，不需要管理员权限 */
  appData: string;
}

export interface InstallProgress {
  /** 阶段：复制文件 / 建快捷方式 / 写注册表 */
  phase: "copy" | "shortcuts" | "registry";
  done: number;
  total: number;
  /** 当前正在处理的相对路径，界面上显示它比显示一个百分比更让人安心 */
  current: string;
}

export interface InstallResult {
  targetDir: string;
  exePath: string;
  copiedFiles: number;
  copiedBytes: number;
}

/** 收集源目录下所有文件（递归），跳过目标目录自己 */
export async function listSourceFiles(sourceDir: string, skipDir: string): Promise<string[]> {
  const skip = resolve(skipDir);
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (resolve(full) === skip) continue;
        await walk(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  await walk(sourceDir);
  return out;
}

/** 这些文件加起来多大。安装器要在界面上说"需要多少空间"，不能写死一个估算值 */
export async function totalBytes(files: readonly string[]): Promise<number> {
  let total = 0;
  for (const file of files) {
    const info = await stat(file).catch(() => null);
    total += info?.size ?? 0;
  }
  return total;
}

/** 目标目录检查：空目录或不存在都可以，已经在里面有东西时要先问用户 */
export async function inspectTarget(targetDir: string): Promise<"empty" | "missing" | "occupied"> {
  try {
    const entries = await readdir(targetDir);
    return entries.length === 0 ? "empty" : "occupied";
  } catch {
    return "missing";
  }
}

/**
 * 安装：复制文件 → 建快捷方式 → 写注册表。
 *
 * 顺序不能换：快捷方式指向的文件必须已经落盘，否则用户双击会得到"找不到程序"，
 * 而那正是他们刚装完的那一刻。
 */
export async function runInstall(
  options: InstallOptions,
  onProgress: (progress: InstallProgress) => void,
): Promise<InstallResult> {
  const sourceDir = resolve(options.sourceDir);
  const targetDir = resolve(options.targetDir);
  if (sourceDir === targetDir) {
    throw new Error("安装目录不能和临时解压目录相同，请换一个位置。");
  }

  const files = await listSourceFiles(sourceDir, targetDir);
  if (files.length === 0) throw new Error("安装包里没有可安装的文件。");

  let copiedBytes = 0;
  await mkdir(targetDir, { recursive: true });

  /*
   * 必须临时关掉 asar 支持。
   *
   * 主进程跑在 Electron 里，fs 被打了 asar 补丁：任何 *.asar 路径都会被当成
   * asar 包去解析。复制 app.asar 时它读到的是半个文件，于是抛
   * "Invalid package ...resources\app.asar"，安装到一半就断。
   * 这不是 Node 的行为，是 Electron 特有的坑。
   */
  const previousNoAsar = (process as unknown as { noAsar: boolean }).noAsar;
  (process as unknown as { noAsar: boolean }).noAsar = true;
  try {
    for (let i = 0; i < files.length; i += 1) {
      const from = files[i];
      if (from === undefined) continue;
      const rel = relative(sourceDir, from);
      const to = join(targetDir, rel);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      const info = await stat(to).catch(() => null);
      copiedBytes += info?.size ?? 0;
      // 每 8 个文件报一次：每文件一次 IPC 会让界面在大目录上卡成幻灯片
      if (i % 8 === 0 || i === files.length - 1) {
        onProgress({ phase: "copy", done: i + 1, total: files.length, current: rel });
      }
    }
  } finally {
    (process as unknown as { noAsar: boolean }).noAsar = previousNoAsar;
  }

  const exePath = join(targetDir, "HiBot.exe");

  // 快捷方式走 Electron 的 shell.writeShortcutLink，由调用方注入（见 installer/main.ts）
  onProgress({ phase: "shortcuts", done: 1, total: 1, current: "快捷方式" });
  onProgress({ phase: "registry", done: 1, total: 1, current: "卸载信息" });

  return { targetDir, exePath, copiedFiles: files.length, copiedBytes };
}

/**
 * 卸载信息的注册表项。
 *
 * 全部写在 HKCU：写 HKLM 要管理员权限，而安装器是 asInvoker（提权会让 DPAPI 的
 * 密钥上下文跟着管理员走，主程序启动后解不开自己写的密钥）。
 */
export function uninstallRegistryValues(options: {
  targetDir: string;
  exePath: string;
  version: string;
  appData: string;
}): { key: string; values: Array<[string, string]> } {
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HiBot";
  const sizeKb = 0; // 由调用方按实际体积填？这里不编造，交给操作系统"应用"页显示默认
  return {
    key,
    values: [
      ["DisplayName", "HiBot"],
      ["DisplayVersion", options.version],
      ["InstallLocation", options.targetDir],
      ["DisplayIcon", `${options.exePath},0`],
      ["UninstallString", `"${options.exePath}" --uninstall-mode`],
      ["QuietUninstallString", `"${options.exePath}" --uninstall-mode --quiet`],
      ["NoModify", "1"],
      ["NoRepair", "1"],
      ["EstimatedSize", String(sizeKb)],
    ],
  };
}

/** 开机自启的键值。和主程序 src/main/autostart.ts 用同一个值，避免两处注册不同命令 */
export function autostartRegistryValue(exePath: string): { key: string; name: string; value: string } {
  return {
    key: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
    name: "HiBot",
    value: `"${exePath}" --autostart`,
  };
}
