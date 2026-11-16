import { describe, expect, it } from "vitest";
import {
  formatShortcut,
  formatShortcutText,
  isEditableElement,
  matches,
  parseShortcut,
  platformOf,
  type Shortcut,
  type ShortcutEventLike,
} from "./keys.js";

/**
 * 快捷键纯函数。
 *
 * 这几条是"按键没反应"的全部常见原因：平台主修饰键、修饰键多按少按、
 * 焦点在输入框里被抢键、拼错的字符串静默失效。全在无 DOM 的环境里钉住。
 */
/** 造一个"按了某个键"的事件。只覆盖用到的字段，其余默认未按下 */
const press = (over: Partial<ShortcutEventLike>): ShortcutEventLike => ({
  key: "k",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
});

const win = { platform: "other", editable: false } as const;
const mac = { platform: "mac", editable: false } as const;

const must = (text: string): Shortcut => {
  const parsed = parseShortcut(text);
  if (parsed === null) throw new Error(`测试前提写错了：${text} 应该能解析`);
  return parsed;
};

describe("parseShortcut", () => {
  it("解析单个键与组合键", () => {
    expect(must("Ctrl+K")).toEqual({ key: "k", ctrl: true, alt: false, shift: false });
    expect(must("Ctrl+Shift+/")).toEqual({ key: "/", ctrl: true, alt: false, shift: true });
    expect(must("Ctrl+Alt+Enter")).toEqual({ key: "enter", ctrl: true, alt: true, shift: false });
  });

  it("大小写、空格、Mod/Cmd/Option 别名都认", () => {
    expect(must("ctrl + k")).toEqual(must("Ctrl+K"));
    expect(must("Mod+K")).toEqual(must("Ctrl+K"));
    expect(must("Cmd+K")).toEqual(must("Ctrl+K"));
    expect(must("Alt+Up")).toEqual(must("Option+ArrowUp"));
    expect(must("Esc")).toEqual({ key: "escape", ctrl: false, alt: false, shift: false });
  });

  it("非法字符串返回 null 而不是抛错", () => {
    // 抛错会让写死快捷键表的模块整个加载失败、界面白屏
    for (const bad of ["", "   ", "Ctrl+", "Ctrl+Foo", "Hyper+K", "Ctrl+Ctrl+K", "Shift+Shift+A", "Ctrl+ "]) {
      expect(parseShortcut(bad), bad).toBeNull();
    }
  });
});

describe("platformOf", () => {
  it("darwin 是 mac，其余都是 other", () => {
    expect(platformOf("darwin")).toBe("mac");
    expect(platformOf("win32")).toBe("other");
    expect(platformOf("linux")).toBe("other");
  });
});

describe("matches", () => {
  const ctrlK = must("Ctrl+K");

  it("Windows/Linux 上 Ctrl+K 命中，只按 K 不命中", () => {
    expect(matches(press({ ctrlKey: true }), ctrlK, win)).toBe(true);
    expect(matches(press({}), ctrlK, win)).toBe(false);
  });

  it("Mac 上 Meta+K 命中，Ctrl+K 不命中（那是另一个组合）", () => {
    expect(matches(press({ metaKey: true }), ctrlK, mac)).toBe(true);
    expect(matches(press({ ctrlKey: true }), ctrlK, mac)).toBe(false);
  });

  it("修饰键必须完全相等：多按 Shift 就不算同一条", () => {
    expect(matches(press({ ctrlKey: true, shiftKey: true }), ctrlK, win)).toBe(false);
    expect(matches(press({ ctrlKey: true, altKey: true }), ctrlK, win)).toBe(false);
    // 反过来：注册的是 Ctrl+Shift+K，只按 Ctrl+K 也不命中
    expect(matches(press({ ctrlKey: true }), must("Ctrl+Shift+K"), win)).toBe(false);
  });

  it("焦点在输入框里时不抢普通字符键，但带 Ctrl/Alt 的照常命中", () => {
    const editable = { platform: "other", editable: true } as const;
    expect(matches(press({ key: "k" }), must("K"), editable)).toBe(false);
    expect(matches(press({ key: "escape" }), must("Esc"), editable)).toBe(false);
    expect(matches(press({ ctrlKey: true }), ctrlK, editable)).toBe(true);
    expect(matches(press({ altKey: true, key: "arrowup" }), must("Alt+ArrowUp"), editable)).toBe(true);
  });

  it("键名归一化：Esc / Escape、Up / ArrowUp 等价", () => {
    expect(matches(press({ key: "Escape" }), must("Esc"), win)).toBe(true);
    expect(matches(press({ key: "ArrowUp" }), must("Up"), win)).toBe(true);
  });
});

describe("isEditableElement", () => {
  it("input / textarea / select / contenteditable 算可输入", () => {
    expect(isEditableElement({ tagName: "INPUT" })).toBe(true);
    expect(isEditableElement({ tagName: "textarea" })).toBe(true);
    expect(isEditableElement({ tagName: "SELECT" })).toBe(true);
    expect(isEditableElement({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableElement({ tagName: "BUTTON" })).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });
});

describe("formatShortcut", () => {
  it("Windows 用加号，Mac 用符号", () => {
    expect(formatShortcut(must("Ctrl+K"), "other")).toBe("Ctrl+K");
    expect(formatShortcut(must("Ctrl+Shift+/"), "other")).toBe("Ctrl+Shift+/");
    expect(formatShortcut(must("Ctrl+K"), "mac")).toBe("⌘K");
    expect(formatShortcut(must("Ctrl+Alt+Enter"), "mac")).toBe("⌘⌥Enter");
  });

  it("特殊键给人话，方向键给箭头", () => {
    expect(formatShortcut(must("Esc"), "other")).toBe("Esc");
    expect(formatShortcut(must("ArrowDown"), "other")).toBe("↓");
  });
});

describe("formatShortcutText", () => {
  it("表里的写法 → 给人看的写法，跟着平台走", () => {
    expect(formatShortcutText("Ctrl+K", "other")).toBe("Ctrl+K");
    expect(formatShortcutText("Ctrl+K", "mac")).toBe("⌘K");
    // 逗号键在两种平台下都只是键名的一部分，不能被当成分隔符吃掉
    expect(formatShortcutText("Ctrl+,", "other")).toBe("Ctrl+,");
    expect(formatShortcutText("Ctrl+,", "mac")).toBe("⌘,");
    expect(formatShortcutText("Ctrl+1", "other")).toBe("Ctrl+1");
  });

  it("单字符与解析不了的写法原样返回（不显示空键帽）", () => {
    expect(formatShortcutText("@", "mac")).toBe("@");
    expect(formatShortcutText("Ctrl+Foo", "other")).toBe("Ctrl+Foo");
  });
});
