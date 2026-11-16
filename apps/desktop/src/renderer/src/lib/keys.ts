/**
 * 快捷键解析与匹配。
 *
 * 为什么单独抽一层纯函数：快捷键是最容易"各处各写一套"的东西——一处判 Ctrl、一处判 Meta、
 * 一处忘了输入框里要放行普通字符，最后表现成"某个键在我这台机器上没反应"。
 * 集中成纯函数之后，Mac / Windows 的差异与输入框的例外都能被单测钉住。
 */

/** 平台只有两类差别：主修饰键是 Meta（Mac）还是 Ctrl（其它） */
export type Platform = "mac" | "other";

/** 一条快捷键。ctrl 表示"平台主修饰键"，不特指键盘上那个 Control */
export interface Shortcut {
  /** 归一化后的键名（小写）；单字符键就是那个字符 */
  readonly key: string;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

/** 匹配时需要的环境：平台决定主修饰键，editable 决定要不要放行普通字符 */
export interface ShortcutContext {
  readonly platform: Platform;
  /** 当前焦点在可输入元素里（input / textarea / contenteditable / select） */
  readonly editable: boolean;
}

/** 只取匹配需要的那几个字段：KeyboardEvent 与测试里的字面量都能传进来 */
export interface ShortcutEventLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

/**
 * 多字符键名。不在表里、又不是单个字符的键一律判非法：
 * "Ctrl+Foo" 这种拼错的东西静默失效比直接报错更难查。
 */
const NAMED_KEYS: ReadonlySet<string> = new Set([
  "escape",
  "enter",
  "tab",
  "space",
  "backspace",
  "delete",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
  "insert",
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
]);

/** 修饰键写法。Mod / Cmd 与 Ctrl 等价：设计文档要求代码里统一写 Mod，这里三种都认 */
const MODIFIER_ALIASES: Readonly<Record<string, "ctrl" | "alt" | "shift">> = {
  ctrl: "ctrl",
  control: "ctrl",
  mod: "ctrl",
  cmd: "ctrl",
  command: "ctrl",
  meta: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
};

/** 键名归一化：字母统一小写，别名折成 KeyboardEvent.key 的写法 */
function normalizeKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (key === "esc") return "escape";
  if (key === "spacebar") return "space";
  if (key === "up") return "arrowup";
  if (key === "down") return "arrowdown";
  if (key === "left") return "arrowleft";
  if (key === "right") return "arrowright";
  return key;
}

/**
 * 解析 "Ctrl+Shift+K" 这类字符串；非法返回 null。
 *
 * 非法包括：空串、只有修饰键（"Ctrl+"）、同一个修饰键写两遍、键名不认识。
 * 返回 null 而不是抛错：调用方在模块初始化时写死快捷键表，抛错会让整个界面白屏。
 */
export function parseShortcut(text: string): Shortcut | null {
  const parts = text
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  for (const part of parts.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()];
    if (modifier === undefined) return null;
    if (modifier === "ctrl") {
      if (ctrl) return null;
      ctrl = true;
    } else if (modifier === "alt") {
      if (alt) return null;
      alt = true;
    } else {
      if (shift) return null;
      shift = true;
    }
  }

  const last = parts[parts.length - 1];
  if (last === undefined) return null;
  const key = normalizeKey(last);
  // 单字符（字母/数字/标点）与已知特殊键才算键；"Ctrl+Foo" 这种拼错的要判非法
  if (key.length !== 1 && !NAMED_KEYS.has(key)) return null;
  // "+" 无法表达（它就是分隔符），空白键名也不认
  if (key === "+" || /\s/.test(key)) return null;

  return { key, ctrl, alt, shift };
}

/** 从 window.hibot.platform 的原始值判断平台。渲染器只拿到 process.platform 的字符串 */
export function platformOf(raw: string): Platform {
  return raw === "darwin" ? "mac" : "other";
}

/** 焦点是否落在可输入元素里。结构化入参：单测不需要 DOM */
export function isEditableElement(
  target: { readonly tagName?: string; readonly isContentEditable?: boolean } | null,
): boolean {
  if (target === null) return false;
  if (target.isContentEditable === true) return true;
  const tag = target.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * 事件是否命中这条快捷键。
 *
 * 三条容易漏掉的规则都在这里：
 * 1. 主修饰键跟着平台走：Mac 上按 Ctrl+K 不算命中 Ctrl+K（那是另一个组合）；
 * 2. 修饰键必须完全相等：Ctrl+Shift+K 不该被 Ctrl+K 吃掉；
 * 3. 焦点在输入框里时，不带 Ctrl/Alt 的组合一律不命中——否则用户打一个字母就被拦走。
 */
export function matches(event: ShortcutEventLike, shortcut: Shortcut, context: ShortcutContext): boolean {
  const mac = context.platform === "mac";
  // 另一个平台的主修饰键按下了：这不是这条快捷键，别抢
  if (mac ? event.ctrlKey : event.metaKey) return false;
  const primary = mac ? event.metaKey : event.ctrlKey;
  if (primary !== shortcut.ctrl) return false;
  if (event.altKey !== shortcut.alt) return false;
  if (event.shiftKey !== shortcut.shift) return false;
  if (context.editable && !shortcut.ctrl && !shortcut.alt) return false;
  return normalizeKey(event.key) === shortcut.key;
}

/** 特殊键的显示名。方向键给箭头，其余给常见写法 */
const KEY_LABELS: Readonly<Record<string, string>> = {
  escape: "Esc",
  enter: "Enter",
  tab: "Tab",
  space: "Space",
  backspace: "Backspace",
  delete: "Delete",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
};

/**
 * 给人看的写法：Mac 用符号（⌘K），其它平台用加号（Ctrl+K）。
 * 速查浮层与按钮 title 都读它，同一个快捷键不会在两处写成两种样子。
 */
export function formatShortcut(shortcut: Shortcut, platform: Platform): string {
  const mac = platform === "mac";
  const key = shortcut.key.length === 1 ? shortcut.key.toUpperCase() : (KEY_LABELS[shortcut.key] ?? shortcut.key);
  const modifiers: string[] = [];
  if (shortcut.ctrl) modifiers.push(mac ? "⌘" : "Ctrl");
  if (shortcut.alt) modifiers.push(mac ? "⌥" : "Alt");
  if (shortcut.shift) modifiers.push(mac ? "⇧" : "Shift");
  return mac ? `${modifiers.join("")}${key}` : [...modifiers, key].join("+");
}

/**
 * 把表里的写法（"Ctrl+K"）转成给人看的写法（Mac 是 ⌘K）。
 *
 * 速查浮层、命令面板右侧的键帽都读它：同一份键位表不能在两处显示成两种样子。
 * 单字符（"@"）原样返回，不必过解析器；解析不出来也原样返回——
 * 界面上出现一个空键帽，比出现一句看不惯的原文更难查。
 */
export function formatShortcutText(text: string, platform: Platform): string {
  if (text.length === 1) return text;
  const shortcut = parseShortcut(text);
  return shortcut === null ? text : formatShortcut(shortcut, platform);
}
