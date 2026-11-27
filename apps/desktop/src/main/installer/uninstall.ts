import { readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 卸载。
 *
 * 和安装共用一套窗口与界面，但这里的每一步都要更小心：安装最坏是没装上，
 * 卸载最坏是删错东西。所以有三道必须保留的护栏：
 *
 * 1. **只删认得的安装目录**：目录里必须有 HiBot.exe 与 resources/app.asar，
 *    否则拒绝。开发目录（有 pnpm-workspace.yaml）一律拒绝——调试时带错参数
 *    不该把仓库删掉。
 * 2. **数据默认不动**：对话、Bot、记忆在 %USERPROFILE%\.hibot，卸载程序不等于
 *    想丢数据。只有用户显式勾选才删。
 * 3. **程序文件交给延时脚本删**：正在运行的 exe 删不掉自己，硬删会留下半个目录，
 *    下次安装直接失败。所以先删能删的，剩下的交给退出后执行的 cmd。
 */

export interface UninstallPlan {
  installDir: string;
  exePath: string;
  desktopShortcut: string;
  startMenuDir: string;
}

export class UnsafeUninstallDirError extends Error {}

/** 认得的安装目录才有资格被删 */
export async function assertInstalledLayout(dir: string): Promise<void> {
  const target = resolve(dir);
  // 开发目录特征：这两个文件在源码根里，安装目录里不会有
  if (existsSync(join(target, "pnpm-workspace.yaml")) || existsSync(join(target, "packages"))) {
    throw new UnsafeUninstallDirError(
      "这个目录看起来是源码仓库，不是安装目录。为安全起见不删它。",
    );
  }
  if (!existsSync(join(target, "HiBot.exe"))) {
    throw new UnsafeUninstallDirError("这个目录里没有 HiBot.exe，不像是装在这里。");
  }
  if (!existsSync(join(target, "resources", "app.asar"))) {
    throw new UnsafeUninstallDirError("这个目录里缺少 resources/app.asar，不像是完整的安装。");
  }
}

/** 快捷方式路径（和安装时写的位置一一对应） */
export function shortcutPaths(input: {
  desktopDir: string;
  startMenuDir: string;
}): { desktop: string; startMenu: string } {
  return {
    desktop: join(input.desktopDir, "HiBot.lnk"),
    startMenu: join(input.startMenuDir, "HiBot", "HiBot.lnk"),
  };
}

/**
 * 延时删除脚本。
 *
 * 程序自己删不掉自己：exe 还在运行时，rmdir 只会删掉一部分文件，留下一个
 * 半残目录。所以最后一步交给 cmd：等进程退出几秒后删目录，再删脚本自己。
 *
 * 路径全部用引号包住：Program Files 里有空格，不加引号会只删到第一个空格前。
 */
export function selfDeleteScript(installDir: string, dataDir: string | null): string {
  const lines = [
    "@echo off",
    "rem 由 HiBot 卸载程序生成：等主进程退出后删除它自己和安装目录",
    "timeout /t 3 /nobreak >nul",
    `rmdir /s /q "${installDir}"`,
  ];
  if (dataDir !== null) {
    lines.push(`rmdir /s /q "${dataDir}"`);
  }
  lines.push('del /f /q "%~f0"');
  return lines.join("\r\n");
}

/** 写脚本到一个临时位置并返回路径。调用方负责 spawn 它 */
export async function writeSelfDeleteScript(script: string): Promise<string> {
  const file = join(
    process.env.TEMP ?? process.env.TMP ?? ".",
    `hibot-uninstall-${Date.now()}.cmd`,
  );
  await writeFile(file, script, "utf8");
  return file;
}

/** 能立刻删掉的部分：快捷方式与注册表项（程序文件交给延时脚本） */
export async function removeShortcutsAndSize(
  plan: UninstallPlan,
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const [label, path] of [
    ["桌面快捷方式", plan.desktopShortcut],
    ["开始菜单快捷方式", plan.startMenuDir],
  ] as const) {
    try {
      await rm(path, { recursive: true, force: true });
      removed.push(label);
    } catch {
      failed.push(label);
    }
  }
  return { removed, failed };
}

/** 安装目录有多大，卸载界面要如实告诉用户即将释放多少空间 */
export async function dirBytes(dir: string): Promise<number> {
  let total = 0;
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
        await walk(full);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        total += info?.size ?? 0;
      }
    }
  }
  await walk(dir);
  return total;
}
