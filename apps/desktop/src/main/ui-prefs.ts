/**
 * 界面/系统偏好的落盘（<HIBOT_HOME>/ui.json）。
 *
 * 为什么不是 electron-store：这里只有五个字段和一个矩形，一个 JSON 文件 + 原子写就够了，
 * 多一个依赖就多一份升级风险，而这个文件一旦读不出来，窗口就起不来。
 *
 * 为什么不用 localStorage：其中三项（关闭到托盘、开机自启、窗口记忆）必须在渲染器
 * 挂载之前就被主进程知道——窗口的 backgroundColor 也得在 createWindow 之前定下来。
 * 渲染器那侧只负责"改"，主进程负责"读"，所以放在磁盘上。
 *
 * 所有读取都不抛：坏 JSON、被截断的文件、权限不足一律当默认值。这是启动路径上的代码，
 * 它抛异常的表现是"应用没反应"，用户连报错都看不到（P-01 的教训）。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type WindowState, parseWindowState } from "./window-state.js";

/** 用户选的三种主题态：system 表示跟随系统，light/dark 是显式选择 */
export type ThemeMode = "light" | "dark" | "system";
/** 真正落到窗口底色与 preload 的两种值：system 已经按系统当前偏好解析过 */
export type ResolvedTheme = "light" | "dark";

/** 冷启动底色要和 styles/00-tokens.css 的 --color-bg 对齐（见下表），否则深色用户会先看见一瞬白 */
export const WINDOW_BACKGROUND: Record<ResolvedTheme, string> = {
  light: "#faf7f5",
  dark: "#130e0c",
};

export interface UiPrefs {
  /** 点 × 收进托盘（默认）还是直接退出 */
  closeToTray: boolean;
  /** 用户希望开机自启。真正生效与否以系统实际状态为准（见 main/autostart.ts） */
  launchAtLogin: boolean;
  /** 记住窗口大小与位置 */
  rememberWindow: boolean;
  /**
   * 用户选的主题态。system 不存"上次解析成的浅/深"——应用关着的时候系统偏好
   * 可能已经变了，留着旧值会让"跟随系统"在下次启动时跟错。
   */
  theme: ThemeMode;
}

export const DEFAULT_UI_PREFS: UiPrefs = {
  closeToTray: true,
  launchAtLogin: false,
  rememberWindow: true,
  theme: "system",
};

/** 磁盘上的完整形状：偏好 + 上次的窗口位置 + 这次启动解析出的实际主题 */
export interface UiFile extends UiPrefs {
  /** 真正用于窗口底色与 preload 的值；theme 为 system 时取系统当前偏好 */
  resolvedTheme: ResolvedTheme;
  window: WindowState | null;
}

export type WriteOutcome = { ok: true } | { ok: false; error: string };

export function uiPrefsFile(home: string): string {
  return join(home, "ui.json");
}

function readRaw(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    // 文件不存在是第一次启动的常态，不值得记日志；坏 JSON 也只是"这次用默认值"
    return {};
  }
}

function boolOf(raw: Record<string, unknown>, key: keyof UiPrefs, fallback: boolean): boolean {
  const value = raw[key];
  return typeof value === "boolean" ? value : fallback;
}

/**
 * 读 ui.json，并把 system 解析成这次启动实际该用的 light|dark。
 *
 * systemTheme 由调用方从 nativeTheme 取（必须在 app ready 之后）：把解析结果
 * 写回文件会让"跟随系统"在系统偏好下一次变化时跟丢，所以这里只算不存。
 */
export function readUiFile(home: string, systemTheme: ResolvedTheme): UiFile {
  const raw = readRaw(uiPrefsFile(home));
  // 旧值 light/dark 仍当显式选择保留；缺省、system、写坏的都退到跟随系统
  const theme: ThemeMode = raw.theme === "light" || raw.theme === "dark" ? raw.theme : "system";
  return {
    closeToTray: boolOf(raw, "closeToTray", DEFAULT_UI_PREFS.closeToTray),
    launchAtLogin: boolOf(raw, "launchAtLogin", DEFAULT_UI_PREFS.launchAtLogin),
    rememberWindow: boolOf(raw, "rememberWindow", DEFAULT_UI_PREFS.rememberWindow),
    theme,
    resolvedTheme: theme === "system" ? systemTheme : theme,
    window: parseWindowState(raw.window),
  };
}

/**
 * 只收认识的键和类型。
 *
 * 一路走 IPC 过来的是渲染器（=外部输入）：它不该能往 ui.json 里塞任意字段，
 * 更不该能把 theme 写成对象——那会让下次启动读到一个不认识的底色。
 */
export function pickUiPatch(raw: unknown): Partial<UiPrefs> {
  if (typeof raw !== "object" || raw === null) return {};
  const record = raw as Record<string, unknown>;
  const patch: Partial<UiPrefs> = {};
  if (typeof record.closeToTray === "boolean") patch.closeToTray = record.closeToTray;
  if (typeof record.launchAtLogin === "boolean") patch.launchAtLogin = record.launchAtLogin;
  if (typeof record.rememberWindow === "boolean") patch.rememberWindow = record.rememberWindow;
  if (record.theme === "light" || record.theme === "dark" || record.theme === "system") {
    patch.theme = record.theme;
  }
  return patch;
}

/**
 * 原子写：先写同目录的临时文件再 rename。
 *
 * 直接覆盖原文件时，写到一半断电/崩溃会留下一个被截断的 ui.json——下次启动读它
 * 就退默认值，用户的主题和托盘选择全丢。rename 在同一分区上是原子的，
 * 要么是旧内容，要么是新内容。
 */
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    // 临时文件不能留在数据目录里：下次 rename 若拿到半个文件会一起坏掉
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 删不掉就算了，值得说的失败在上面那个 throw 里
    }
    throw error;
  }
}

/** 把 patch 合进现有文件。返回失败原因，交给设置面板原样说出来（不要静默失败） */
export function writeUiPrefs(home: string, patch: Partial<UiPrefs>): WriteOutcome {
  if (Object.keys(patch).length === 0) return { ok: true };
  const file = uiPrefsFile(home);
  const current = readRaw(file);
  const next = { ...current, ...patch };
  try {
    writeAtomic(file, JSON.stringify(next, null, 2) + "\n");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 记下窗口位置。null = 用户关掉了"记住窗口"，顺手把旧矩形抹掉：
 * 关掉再打开时如果还能恢复出上次的位置，那个开关就等于没关。
 *
 * 失败不报：这是退出路径上的收尾动作，弹不出任何东西，记了也没人看得见。
 */
export function writeWindowState(home: string, state: WindowState | null): void {
  const file = uiPrefsFile(home);
  const current = readRaw(file);
  try {
    writeAtomic(file, JSON.stringify({ ...current, window: state }, null, 2) + "\n");
  } catch {
    // 忽略：位置记不住只是下次窗口开在默认位置
  }
}
