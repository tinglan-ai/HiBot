import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  UnsafeUninstallDirError,
  assertInstalledLayout,
  selfDeleteScript,
  shortcutPaths,
} from "./uninstall.js";

/**
 * 卸载的护栏。
 *
 * 安装最坏是没装上，卸载最坏是删错目录。所以这几个判定必须单独测：
 * 什么样的目录才有资格被删、脚本里的路径有没有加引号。
 */

/** 造一个"像安装目录"的目录树 */
function fakeInstall(): string {
  const root = mkdtempSync(join(tmpdir(), "hibot-uninst-"));
  writeFileSync(join(root, "HiBot.exe"), "exe");
  mkdirSync(join(root, "resources"));
  writeFileSync(join(root, "resources", "app.asar"), "asar");
  return root;
}

describe("assertInstalledLayout", () => {
  it("认得的安装目录：放行", async () => {
    await expect(assertInstalledLayout(fakeInstall())).resolves.toBeUndefined();
  });

  it("源码仓库：拒绝（这是最危险的一种误删）", async () => {
    const repo = mkdtempSync(join(tmpdir(), "hibot-repo-"));
    writeFileSync(join(repo, "pnpm-workspace.yaml"), "packages: []");
    mkdirSync(join(repo, "packages"));
    writeFileSync(join(repo, "HiBot.exe"), "exe");
    mkdirSync(join(repo, "resources"));
    writeFileSync(join(repo, "resources", "app.asar"), "asar");
    // 即使它同时满足"有 exe 有 asar"，也要因为有 pnpm-workspace.yaml 而被拒
    await expect(assertInstalledLayout(repo)).rejects.toBeInstanceOf(UnsafeUninstallDirError);
  });

  it("没有 HiBot.exe 的目录：拒绝", async () => {
    const empty = mkdtempSync(join(tmpdir(), "hibot-empty-"));
    await expect(assertInstalledLayout(empty)).rejects.toBeInstanceOf(UnsafeUninstallDirError);
  });

  it("缺 resources/app.asar 的目录：拒绝（说明安装不完整）", async () => {
    const partial = mkdtempSync(join(tmpdir(), "hibot-partial-"));
    writeFileSync(join(partial, "HiBot.exe"), "exe");
    await expect(assertInstalledLayout(partial)).rejects.toBeInstanceOf(UnsafeUninstallDirError);
  });
});

describe("selfDeleteScript", () => {
  it("路径一律加引号：Program Files 里有空格，不加就只删到第一个空格前", () => {
    const script = selfDeleteScript("C:\\Program Files\\HiBot", null);
    expect(script).toContain('rmdir /s /q "C:\\Program Files\\HiBot"');
    expect(script).toContain("timeout /t 3");
    // 没要求删数据时，脚本里不该出现任何数据目录
    expect(script).not.toContain(".hibot");
  });

  it("勾了删数据才把数据目录写进去", () => {
    const script = selfDeleteScript("C:\\HiBot", "C:\\Users\\me\\.hibot");
    expect(script).toContain('rmdir /s /q "C:\\Users\\me\\.hibot"');
  });

  it("最后自删，否则临时目录里会留一个 .cmd", () => {
    expect(selfDeleteScript("C:\\HiBot", null)).toContain('del /f /q "%~f0"');
  });
});

describe("shortcutPaths", () => {
  it("桌面与开始菜单的位置和安装时写的一致", () => {
    const paths = shortcutPaths({
      desktopDir: "C:\\Users\\me\\Desktop",
      startMenuDir: "C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs",
    });
    expect(paths.desktop).toBe("C:\\Users\\me\\Desktop\\HiBot.lnk");
    expect(paths.startMenu).toContain("HiBot.lnk");
  });
});
