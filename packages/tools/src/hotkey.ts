/**
 * 快捷键的解析：把「Ctrl+Shift+S」翻成 SendKeys 能吃的格式，并当场判危不危险。
 *
 * 纯函数、不碰子进程：这条规则是 CU-3 最要紧的一处**安全判断**（哪些组合根本不该发、
 * 哪些发了要标红），必须能在 node 里一条一条测，而不是起个窗口试。
 *
 * ## Win 键为什么干脆不支持
 *
 * `System.Windows.Forms.SendKeys` 发不出 Win 键——它走的是 `keybd_event` 之上的
 * 字符映射，Win 键不在里面。要发只能 P/Invoke，而 Win 键组合正是最危险的一类
 * （`Win+R` 直接开运行框、`Win+L` 锁屏、`Win+U` 进辅助功能）。
 * **发不出去 + 最危险 = 不做**：比"先做了再想办法拦"干净。
 */

/** 解析结果：要么拿到能发的东西，要么拿到一句人话。 */
export type HotkeyResult =
  | { ok: true; sendKeys: string; label: string; risky: boolean }
  | { ok: false; reason: string };

/** 修饰键 → SendKeys 前缀。顺序固定，同一个组合永远得到同一个字符串（可测、可去重） */
const MODIFIERS: Readonly<Record<string, string>> = {
  ctrl: "^",
  control: "^",
  alt: "%",
  shift: "+",
};

/** 主键名 → SendKeys 写法。没收录的（字母、数字、F1-F24）单独处理。 */
const NAMED_KEYS: Readonly<Record<string, string>> = {
  enter: "{ENTER}",
  return: "{ENTER}",
  tab: "{TAB}",
  esc: "{ESC}",
  escape: "{ESC}",
  space: " ",
  backspace: "{BACKSPACE}",
  bs: "{BACKSPACE}",
  delete: "{DELETE}",
  del: "{DELETE}",
  insert: "{INSERT}",
  ins: "{INSERT}",
  home: "{HOME}",
  end: "{END}",
  pageup: "{PGUP}",
  pgup: "{PGUP}",
  pagedown: "{PGDN}",
  pgdn: "{PGDN}",
  left: "{LEFT}",
  right: "{RIGHT}",
  up: "{UP}",
  down: "{DOWN}",
  printscreen: "{PRTSC}",
  prtsc: "{PRTSC}",
};

/**
 * 一律拒绝的组合。
 *
 * 这几条不是"危险"，是**不该由程序替你按**：锁屏、系统保留键、切到安全桌面。
 * 用户自己在键盘上按是正常的，让一个模型去按不是。
 */
const FORBIDDEN: ReadonlyArray<readonly [string, string]> = [
  ["ctrl+alt+del", "Ctrl+Alt+Delete 是系统保留组合，程序发不出来，也不该发"],
  ["alt+del", "Alt+Delete 是系统保留组合"],
  ["ctrl+esc", "Ctrl+Esc 会直接打开开始菜单，等同于 Win 键"],
];

/**
 * 能发、但要在审批卡上标红的组合。
 *
 * `Alt+F4` 关掉窗口可能丢掉没保存的东西；`Ctrl+Shift+Esc` 直接掀开任务管理器。
 * 它们不是禁止，只是**不该和 Ctrl+S 长一个样**。
 */
const RISKY: readonly RegExp[] = [/^alt\+f4$/u, /^ctrl\+shift\+esc$/u, /^alt\+tab$/u];

/** 单条最多几个修饰键：三个以上基本是想拼 Win 键但那发不出去 */
const MAX_MODIFIERS = 3;

/**
 * 解析一条快捷键。
 *
 * 接受大小写混写、允许空格（「Ctrl + S」），修饰键只认 Ctrl / Alt / Shift。
 */
export function parseHotkey(raw: string): HotkeyResult {
  const text = raw.trim();
  if (text === "") return { ok: false, reason: "快捷键是空的" };

  const parts = text
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) return { ok: false, reason: "快捷键是空的" };

  const main = parts.at(-1) ?? "";
  const modifierNames = parts.slice(0, -1).map((part) => part.toLowerCase());

  if (modifierNames.length > MAX_MODIFIERS) {
    return { ok: false, reason: `最多三个修饰键，这条有 ${modifierNames.length} 个` };
  }

  const prefixes: string[] = [];
  const labels: string[] = [];
  for (const name of modifierNames) {
    if (name === "win" || name === "winleft" || name === "winright" || name === "meta" || name === "cmd") {
      return { ok: false, reason: "Win 键发不出来（SendKeys 不支持），而且 Win+R / Win+L 这类组合风险太高" };
    }
    const prefix = MODIFIERS[name];
    if (prefix === undefined) {
      return { ok: false, reason: `认不出这个修饰键：「${name}」。只支持 Ctrl、Alt、Shift` };
    }
    prefixes.push(prefix);
    labels.push(name === "control" ? "Ctrl" : name === "ctrl" ? "Ctrl" : name === "alt" ? "Alt" : "Shift");
  }

  const normalizedMain = main.toLowerCase();
  let keyText: string;
  if (/^f([1-9]|1[0-9]|2[0-4])$/u.test(normalizedMain)) {
    keyText = `{${normalizedMain.toUpperCase()}}`;
  } else if (/^[a-z0-9]$/u.test(normalizedMain)) {
    keyText = normalizedMain;
  } else {
    const named = NAMED_KEYS[normalizedMain];
    if (named === undefined) {
      return { ok: false, reason: `认不出这个键：「${main}」。字母、数字、F1-F24 与常用键（Enter/Tab/Esc/方向键…）之外的不支持` };
    }
    keyText = named;
  }

  /**
   * 展示用的主键名：字母数字与 F 键全大写，其余键首字母大写（Esc / Enter / PageUp）。
   * 全大写会把 "Ctrl+Shift+ESC" 写得像个缩写词，用户认起来慢一拍。
   */
  const displayMain = /^([a-z0-9]|f\d+)$/u.test(normalizedMain)
    ? normalizedMain.toUpperCase()
    : `${main.charAt(0).toUpperCase()}${main.slice(1).toLowerCase()}`;
  const label = [...labels, displayMain].join("+");
  const canonical = `${modifierNames.map((n) => (n === "control" ? "ctrl" : n)).join("+")}+${normalizedMain}`;

  for (const [bad, reason] of FORBIDDEN) {
    if (canonical === bad) return { ok: false, reason };
  }
  // 只有修饰键没有主键的组合（Ctrl+ 之类）上面的主键检查会先拦住，这里防的是"主键恰好是修饰键名"
  if (MODIFIERS[normalizedMain] !== undefined) {
    return { ok: false, reason: `「${main}」是修饰键，还需要一个主键（例如 Ctrl+${main}）` };
  }

  return {
    ok: true,
    sendKeys: `${prefixes.join("")}${keyText}`,
    label,
    risky: RISKY.some((pattern) => pattern.test(canonical)),
  };
}
