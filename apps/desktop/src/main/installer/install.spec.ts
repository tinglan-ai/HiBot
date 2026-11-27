import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  autostartRegistryValue,
  inspectTarget,
  listSourceFiles,
  uninstallRegistryValues,
} from "./install.js";

/**
 * 安装器里"判定"的那部分。
 *
 * 这里不测真实复制（那要几百 MB 和几十秒），只测三件判定错了会很糟的事：
 * 该复制哪些文件、目标目录能不能装、注册表写什么。
 * 复制本身由 e2e 的真机安装覆盖。
 */

function makeTree(): string {
  const root = mkdtempSync(join(tmpdir(), "hibot-install-"));
  mkdirSync(join(root, "locales"), { recursive: true });
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(join(root, "HiBot.exe"), "exe");
  writeFileSync(join(root, "locales", "zh-CN.pak"), "pak");
  writeFileSync(join(root, "resources", "app.asar"), "asar");
  return root;
}

describe("listSourceFiles", () => {
  it("递归列出所有文件，不含目录本身", async () => {
    const root = makeTree();
    const files = await listSourceFiles(root, join(root, "__none__"));
    const names = files.map((f) => f.slice(root.length + 1).replace(/\\/g, "/")).toSorted();
    expect(names).toEqual(["HiBot.exe", "locales/zh-CN.pak", "resources/app.asar"]);
  });

  it("跳过目标目录：用户把安装位置选在解压目录里面时不会自己复制自己", async () => {
    const root = makeTree();
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "existing.txt"), "x");
    const files = await listSourceFiles(root, target);
    expect(files.some((f) => f.includes("target"))).toBe(false);
  });
});

describe("inspectTarget", () => {
  it("区分不存在、空目录、已经有东西", async () => {
    const root = mkdtempSync(join(tmpdir(), "hibot-target-"));
    expect(await inspectTarget(join(root, "nope"))).toBe("missing");
    mkdirSync(join(root, "empty"));
    expect(await inspectTarget(join(root, "empty"))).toBe("empty");
    mkdirSync(join(root, "busy"));
    writeFileSync(join(root, "busy", "a.txt"), "a");
    // 已经装了旧版本也走这条：安装器会让用户确认覆盖
    expect(await inspectTarget(join(root, "busy"))).toBe("occupied");
  });
});

describe("注册表内容", () => {
  it("卸载项指向 --uninstall-mode，并且不需要管理员权限（全部在 HKCU）", () => {
    const entry = uninstallRegistryValues({
      targetDir: "C:\\Users\\me\\Programs\\HiBot",
      exePath: "C:\\Users\\me\\Programs\\HiBot\\HiBot.exe",
      version: "0.2.0",
      appData: "C:\\Users\\me\\AppData\\Roaming",
    });
    expect(entry.key.startsWith("HKCU\\")).toBe(true);
    const map = new Map(entry.values);
    expect(map.get("DisplayName")).toBe("HiBot");
    expect(map.get("DisplayVersion")).toBe("0.2.0");
    expect(map.get("UninstallString")).toContain("--uninstall-mode");
    // 禁止"修改/修复"：装了之后没有那种入口，写 1 才不会在应用页里冒出无效按钮
    expect(map.get("NoModify")).toBe("1");
    expect(map.get("NoRepair")).toBe("1");
  });

  it("自启命令与主程序 autostart.ts 用同一个参数名", () => {
    const auto = autostartRegistryValue("C:\\Program Files\\HiBot\\HiBot.exe");
    expect(auto.key).toContain("CurrentVersion\\Run");
    expect(auto.name).toBe("HiBot");
    // 引号必须有：路径里带空格时不加引号会启动失败
    expect(auto.value).toBe('"C:\\Program Files\\HiBot\\HiBot.exe" --autostart');
  });
});
