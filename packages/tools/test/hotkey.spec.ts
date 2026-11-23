import { describe, expect, it } from "vitest";
import { parseHotkey } from "../src/hotkey.js";

/**
 * 快捷键解析：这是 CU-3 唯一能在 node 里测干净的**安全判断**。
 * 发出去之后按对了没有只能在真机上看，但"这条组合该不该发"必须在这里定死。
 */

describe("parseHotkey：正常组合", () => {
  it("Ctrl+S 变成 ^s", () => {
    const got = parseHotkey("Ctrl+S");
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.sendKeys).toBe("^s");
    expect(got.label).toBe("Ctrl+S");
    expect(got.risky).toBe(false);
  });

  it("大小写与空格都容错：「ctrl + shift + s」与「Ctrl+Shift+S」是同一条", () => {
    const a = parseHotkey("ctrl + shift + s");
    const b = parseHotkey("Ctrl+Shift+S");
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.sendKeys).toBe("^+s");
    expect(a.sendKeys).toBe(b.sendKeys);
    expect(a.label).toBe("Ctrl+Shift+S");
  });

  it("功能键走花括号：F5 / F12", () => {
    const f5 = parseHotkey("F5");
    const f12 = parseHotkey("Ctrl+F12");
    expect(f5.ok && f5.sendKeys).toBe("{F5}");
    expect(f12.ok && f12.sendKeys).toBe("^{F12}");
  });

  it("常用键有名字：Enter / Tab / Esc / 方向键", () => {
    expect(parseHotkey("Ctrl+Enter").ok && (parseHotkey("Ctrl+Enter") as { sendKeys: string }).sendKeys).toBe(
      "^{ENTER}",
    );
    expect(parseHotkey("Tab").ok && (parseHotkey("Tab") as { sendKeys: string }).sendKeys).toBe("{TAB}");
    expect(parseHotkey("Esc").ok && (parseHotkey("Esc") as { sendKeys: string }).sendKeys).toBe("{ESC}");
    expect(parseHotkey("Ctrl+Home").ok && (parseHotkey("Ctrl+Home") as { sendKeys: string }).sendKeys).toBe(
      "^{HOME}",
    );
  });

  it("单个字母也是合法快捷键（没有修饰键）", () => {
    const got = parseHotkey("a");
    expect(got.ok && got.sendKeys).toBe("a");
  });
});

describe("parseHotkey：危险组合", () => {
  it("Alt+F4 能发但标红——关窗口可能丢东西", () => {
    const got = parseHotkey("Alt+F4");
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.sendKeys).toBe("%{F4}");
    expect(got.risky).toBe(true);
  });

  it("Ctrl+Shift+Esc（任务管理器）与 Alt+Tab 也标红", () => {
    expect(parseHotkey("Ctrl+Shift+Esc")).toMatchObject({ ok: true, risky: true });
    expect(parseHotkey("Alt+Tab")).toMatchObject({ ok: true, risky: true });
  });

  it("Ctrl+S 这类日常组合不标红：红标只该留给真的会出事的那几条", () => {
    expect(parseHotkey("Ctrl+S")).toMatchObject({ ok: true, risky: false });
    expect(parseHotkey("Ctrl+Z")).toMatchObject({ ok: true, risky: false });
  });
});

describe("parseHotkey：一律拒绝的", () => {
  it("Win 键直接拒：发不出来，而且 Win+R / Win+L 本来就不该由程序按", () => {
    const got = parseHotkey("Win+R");
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reason).toContain("Win 键");
  });

  it("Ctrl+Alt+Delete 是系统保留组合", () => {
    const got = parseHotkey("Ctrl+Alt+Del");
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reason).toContain("系统保留");
  });

  it("认不出的键明确说认不出，不猜一个相近的", () => {
    const got = parseHotkey("Ctrl+Hyper");
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reason).toContain("认不出");
  });

  it("空串与只有修饰键的都拒", () => {
    expect(parseHotkey("").ok).toBe(false);
    expect(parseHotkey("Ctrl+").ok).toBe(false);
  });

  it("超过三个修饰键的拒（再拼下去基本就是想绕 Win 键）", () => {
    expect(parseHotkey("Ctrl+Alt+Shift+Win+X").ok).toBe(false);
  });
});
