import { keepFocusInside, useDialogFocus } from "../hooks/use-dialog-focus.js";
import { formatShortcut, parseShortcut, type Platform } from "../lib/keys.js";

/**
 * 一条快捷键说明。
 *
 * 只列**真的能按**的键：文档《03-交互》§5 里还有 A/D 批准拒绝、Ctrl+R 重试等规划项，
 * 它们没有实现，写进速查浮层等于教用户按一个没反应的键。
 * 所以这张表跟着代码走，不跟着文档抄。
 */
export interface KeymapEntry {
  readonly label: string;
  /** 一行可能有两条键（比如候选里上下移动），显示时用「/」隔开 */
  readonly shortcuts: readonly string[];
}

export interface KeymapGroup {
  readonly title: string;
  readonly entries: readonly KeymapEntry[];
}

/**
 * 四组：全局 / 对话 / 审批 / 任务（HIB-135）。
 *
 * 分组的意义是"我在哪一屏该按什么"：全局三条任何地方都能用，其余三组各自在
 * 对应面板里生效。混成一张长表，用户还是得从头读到尾。
 */
export const KEYMAP_GROUPS: readonly KeymapGroup[] = [
  {
    title: "全局",
    entries: [
      { label: "打开「对话」面板并定位到搜索框", shortcuts: ["Ctrl+K"] },
      { label: "打开 / 关闭这张速查表", shortcuts: ["Ctrl+/"] },
      { label: "关闭最上层的浮层", shortcuts: ["Esc"] },
    ],
  },
  {
    title: "对话",
    entries: [
      { label: "发送消息", shortcuts: ["Enter"] },
      { label: "换行", shortcuts: ["Shift+Enter"] },
      { label: "清空还没发出去的草稿（有草稿时）", shortcuts: ["Esc"] },
      { label: "唤起同事候选（群里打一个 @）", shortcuts: ["@"] },
      { label: "在候选里上下移动", shortcuts: ["ArrowUp", "ArrowDown"] },
      { label: "选中候选 / 收起候选", shortcuts: ["Enter", "Esc"] },
      // 虚拟化之后屏外的消息不在 DOM 里，原生 Home/End 到不了首尾，只能靠这两个键
      { label: "滚到这段对话的开头 / 结尾", shortcuts: ["Ctrl+Home", "Ctrl+End"] },
    ],
  },
  {
    title: "审批",
    entries: [
      { label: "在「拒绝 / 允许这一次 / 总是允许」之间移动", shortcuts: ["Tab"] },
      { label: "执行当前聚焦的按钮", shortcuts: ["Enter"] },
      { label: "展开 / 收起「看看参数」", shortcuts: ["Enter"] },
      { label: "关掉弹层或收起确认条", shortcuts: ["Esc"] },
    ],
  },
  {
    title: "任务",
    entries: [
      { label: "展开 / 收起某条任务的详情", shortcuts: ["Enter"] },
      { label: "停止正在跑的任务", shortcuts: ["Tab"] },
      { label: "关闭任务面板", shortcuts: ["Esc"] },
    ],
  },
];

/**
 * 快捷键速查浮层（Ctrl+/）。
 *
 * 做成弹层而不是设置里的一页：用户按 Ctrl+/ 是因为"我现在想按某个键但忘了"，
 * 那一刻他在对话里，跳到设置页再跳回来会把上下文打断。
 */
export function KeymapOverlay({
  platform,
  onClose,
}: {
  platform: Platform;
  onClose: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  return (
    <div className="settings" data-testid="keymap-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--keymap"
        role="dialog"
        aria-modal="true"
        aria-labelledby="keymap-title"
        data-testid="keymap-overlay"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="keymap-title">
          快捷键
        </h2>
        <p className="settings__intro">
          这里只列真的能按的键。输入框里的 Enter 是发送、Shift+Enter 是换行；带 Ctrl 的组合在输入框里也有效。
        </p>

        {KEYMAP_GROUPS.map((group) => (
          <section className="keymap__group" key={group.title} aria-label={group.title} data-testid="keymap-group">
            <h3 className="keymap__title">{group.title}</h3>
            <dl className="keymap__list">
              {group.entries.map((entry) => (
                <div className="keymap__row" key={entry.label}>
                  <dt className="keymap__label">{entry.label}</dt>
                  <dd className="keymap__keys">
                    {entry.shortcuts.map((text, index) => (
                      <span key={text}>
                        {/* 分隔符对读屏是噪音：两条键之间用「/」视觉分开就够 */}
                        {index === 0 ? null : (
                          <span className="keymap__sep" aria-hidden="true">
                            /
                          </span>
                        )}
                        <kbd className="keymap__key">{formatKey(text, platform)}</kbd>
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}

        <div className="settings__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} data-testid="keymap-close">
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 单个键的显示文本。
 *
 * 表里的写法（"Ctrl+K"）是给 matches 用的，显示要跟着平台走（Mac 是 ⌘K）。
 * "@" 这种没有修饰键的单字符直接原样显示，不必过解析器。
 */
function formatKey(text: string, platform: Platform): string {
  if (text.length === 1) return text;
  const shortcut = parseShortcut(text);
  // 解析不出来就原样显示：速查表里出现一个空框比出现原文更难查
  return shortcut === null ? text : formatShortcut(shortcut, platform);
}
