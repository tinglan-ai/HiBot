import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_UI_PREFS,
  WINDOW_BACKGROUND,
  pickUiPatch,
  readUiFile,
  uiPrefsFile,
  writeUiPrefs,
  writeWindowState,
} from "./ui-prefs.js";

const dirs: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-ui-prefs-"));
  dirs.push(dir);
  return dir;
}

function readJson(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(uiPrefsFile(dir), "utf8")) as Record<string, unknown>;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("读 ui.json", () => {
  it("文件不存在时全是默认值：收进托盘、不记住窗口关、浅色底", () => {
    expect(readUiFile(home())).toEqual({ ...DEFAULT_UI_PREFS, window: null });
    expect(WINDOW_BACKGROUND.light).toBe("#faf7f5");
    expect(WINDOW_BACKGROUND.dark).toBe("#130e0c");
  });

  it("坏 JSON / 顶层不是对象时退默认值，不抛（启动路径上的代码不能炸）", () => {
    const broken = home();
    writeFileSync(uiPrefsFile(broken), '{ "closeToTray": fal');
    expect(readUiFile(broken)).toEqual({ ...DEFAULT_UI_PREFS, window: null });

    const array = home();
    writeFileSync(uiPrefsFile(array), "[1,2,3]");
    expect(readUiFile(array)).toEqual({ ...DEFAULT_UI_PREFS, window: null });
  });

  it("字段类型不对时逐项退默认值，好的那些仍然生效", () => {
    const dir = home();
    writeFileSync(
      uiPrefsFile(dir),
      JSON.stringify({ closeToTray: false, launchAtLogin: "yes", rememberWindow: true, theme: "purple" }),
    );
    expect(readUiFile(dir)).toEqual({ closeToTray: false, launchAtLogin: false, rememberWindow: true, theme: "light", window: null });
  });

  it("记住的窗口位置能读回来，坏矩形当没记住", () => {
    const dir = home();
    writeFileSync(uiPrefsFile(dir), JSON.stringify({ window: { x: 10, y: 20, width: 1000, height: 700, maximized: false } }));
    expect(readUiFile(dir).window).toEqual({ x: 10, y: 20, width: 1000, height: 700, maximized: false });

    const bad = home();
    writeFileSync(uiPrefsFile(bad), JSON.stringify({ window: { x: 10 } }));
    expect(readUiFile(bad).window).toBeNull();
  });
});

describe("写 ui.json", () => {
  it("只改 patch 里的键，其它字段与窗口位置原样保留", () => {
    const dir = home();
    writeWindowState(dir, { x: 5, y: 6, width: 1000, height: 700, maximized: true });
    expect(writeUiPrefs(dir, { closeToTray: false })).toEqual({ ok: true });

    const file = readUiFile(dir);
    expect(file.closeToTray).toBe(false);
    expect(file.rememberWindow).toBe(DEFAULT_UI_PREFS.rememberWindow);
    expect(file.window).toEqual({ x: 5, y: 6, width: 1000, height: 700, maximized: true });
  });

  it("写窗口位置不会把已有偏好冲掉；传 null 时把旧矩形抹掉", () => {
    const dir = home();
    writeUiPrefs(dir, { theme: "dark", launchAtLogin: true });
    writeWindowState(dir, { x: 1, y: 2, width: 1100, height: 750, maximized: false });

    expect(readJson(dir)).toMatchObject({ theme: "dark", launchAtLogin: true, window: { width: 1100 } });

    writeWindowState(dir, null);
    expect(readUiFile(dir)).toEqual({ ...DEFAULT_UI_PREFS, theme: "dark", launchAtLogin: true, window: null });
  });

  it("空 patch 不落盘：设置面板每次打开都写一次的话，文件里会多出一堆没意义的默认值", () => {
    const dir = home();
    expect(writeUiPrefs(dir, {})).toEqual({ ok: true });
    expect(() => readFileSync(uiPrefsFile(dir), "utf8")).toThrow();
  });

  it("目录不可写时返回失败原因，交给面板说出来", () => {
    const blocked = home();
    // 拿一个普通文件冒充数据目录：mkdir 必然失败
    const notADir = join(blocked, "data-is-a-file");
    writeFileSync(notADir, "");
    const result = writeUiPrefs(notADir, { closeToTray: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});

describe("IPC 来的 patch 先过一遍白名单", () => {
  it("只收认识的键和正确的类型", () => {
    expect(pickUiPatch({ closeToTray: false, theme: "dark", extra: 1, launchAtLogin: "true", rememberWindow: true })).toEqual({
      closeToTray: false,
      theme: "dark",
      rememberWindow: true,
    });
  });

  it("非对象一律空 patch", () => {
    expect(pickUiPatch(null)).toEqual({});
    expect(pickUiPatch("dark")).toEqual({});
    expect(pickUiPatch([])).toEqual({});
  });
});
