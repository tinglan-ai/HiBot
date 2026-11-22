/**
 * 系统区的偏好（HIB-144/145）：点 × 收托盘还是退出、开机自启、窗口记忆、以及给主进程的底色主题。
 *
 * 落在 <HIBOT_HOME>/ui.json，读写在主进程（main/ui-prefs.ts）。这里只做两件事：
 * 调 IPC，以及把返回的形状归一化——主进程返回的东西经过一层桥，可能是旧版外壳、
 * 可能少字段；让设置面板自己去猜字段，坏一个字段就会整块炸掉。
 *
 * 为什么这里不跟 localStorage（lib/theme.ts 那样）：这三项要在窗口创建**之前**被主进程知道，
 * 渲染器那时候还没跑起来。
 */

import type { ThemeMode } from "./theme.js";

export interface UiPrefs {
  /** 点 × 收进托盘（默认）还是直接退出 */
  closeToTray: boolean;
  /** 用户希望开机自启；真正生效与否看系统实际状态 */
  launchAtLogin: boolean;
  rememberWindow: boolean;
  /** 用户选的主题态：主进程下次冷启动时按它（system 再问一次系统）定窗口底色 */
  theme: ThemeMode;
}

/** 与 main/ui-prefs.ts 的 DEFAULT_UI_PREFS 保持一致：读不到文件时两边给的答案必须一样 */
export const DEFAULT_UI_PREFS: UiPrefs = {
  closeToTray: true,
  launchAtLogin: false,
  rememberWindow: true,
  theme: "system",
};

export interface UiPrefsState {
  prefs: UiPrefs;
  /** 系统的实际状态（任务管理器/系统设置里关掉后这里应为 false） */
  autostart: boolean;
}

export interface UiPrefsSaveResult {
  ok: boolean;
  /** 保存后主进程重读出来的状态：面板直接拿它显示，不自己推断 */
  state: UiPrefsState;
  /** 给用户看的原因；ok 为 true 时一定是 null */
  error: string | null;
}

export interface UiPrefsBridge {
  loadUiPrefs(): Promise<unknown>;
  saveUiPrefs(patch: Partial<UiPrefs>): Promise<unknown>;
}

/**
 * 从 window（或测试里的假对象）上取桥。
 *
 * 取不到就返回 null 而不是抛：开发时用浏览器打开渲染器、或者装了一个还没有这两个通道的旧外壳，
 * 都不该让整个设置面板打不开——面板会显示"这版外壳没接上"。
 */
export function uiPrefsBridge(win: unknown): UiPrefsBridge | null {
  const hibot = (win as { hibot?: { loadUiPrefs?: unknown; saveUiPrefs?: unknown } } | null | undefined)?.hibot;
  if (typeof hibot?.loadUiPrefs !== "function" || typeof hibot.saveUiPrefs !== "function") return null;
  return hibot as unknown as UiPrefsBridge;
}

/**
 * 渲染器里默认的那座桥。
 *
 * 设置面板的组件单测是在 node 环境里**直接调用组件函数**的（没有 jsdom，也就没有 window）。
 * 那里取不到桥就当"这版外壳没接上"，整块退化成一句说明——不能让面板因为一个取不到的
 * 全局对象整片渲染失败。
 */
export function currentBridge(): UiPrefsBridge | null {
  return typeof window === "undefined" ? null : uiPrefsBridge(window);
}

function boolOf(raw: Record<string, unknown>, key: "closeToTray" | "launchAtLogin" | "rememberWindow"): boolean {
  const value = raw[key];
  return typeof value === "boolean" ? value : DEFAULT_UI_PREFS[key];
}

export function parsePrefs(raw: unknown): UiPrefs {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_UI_PREFS };
  const record = raw as Record<string, unknown>;
  return {
    closeToTray: boolOf(record, "closeToTray"),
    launchAtLogin: boolOf(record, "launchAtLogin"),
    rememberWindow: boolOf(record, "rememberWindow"),
    // 只认这三个词：认错了会在深色主题下用一个浅色窗口起屏（反过来会闪一下深色）
    theme: record.theme === "light" || record.theme === "dark" ? record.theme : "system",
  };
}

export function parseState(raw: unknown): UiPrefsState {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return { prefs: parsePrefs(record.prefs), autostart: record.autostart === true };
}

export async function loadPrefs(bridge: UiPrefsBridge): Promise<UiPrefsState> {
  return parseState(await bridge.loadUiPrefs());
}

/**
 * 保存一次。回包里的 prefs/autostart 是主进程重读后的事实，直接采用；
 * 回包不像话（旧外壳、通道被拒）就保留原状态并报错，而不是把界面清成默认值。
 */
export async function savePrefs(
  bridge: UiPrefsBridge,
  patch: Partial<UiPrefs>,
  current: UiPrefsState,
): Promise<UiPrefsSaveResult> {
  let raw: unknown;
  try {
    raw = await bridge.saveUiPrefs(patch);
  } catch (error) {
    return { ok: false, state: current, error: error instanceof Error ? error.message : String(error) };
  }
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, state: current, error: "设置没有保存成功，请再试一次" };
  }
  const record = raw as Record<string, unknown>;
  const error = typeof record.error === "string" && record.error.trim() !== "" ? record.error : null;
  return { ok: record.ok === true && error === null, state: parseState(record), error };
}

/**
 * 把当前主题**用户态**同步给主进程，供下次冷启动时定窗口底色。
 *
 * 为什么写 mode 而不是 resolved：system 要留到下次启动再问系统——应用关着的
 * 时候系统偏好可能已经变了，存一个解析死的 light/dark 会让"跟随系统"跟丢。
 *
 * 失败一律咽掉：这只影响"下次启动的第一帧白不白闪"，而它在启动路径上——
 * 一个写不进去的 ui.json 不该让切主题失败。
 */
export function saveTheme(bridge: UiPrefsBridge | null, theme: ThemeMode): void {
  if (bridge === null) return;
  void bridge.saveUiPrefs({ theme }).catch(() => {});
}
