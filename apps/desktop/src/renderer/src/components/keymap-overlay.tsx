import { useState, useSyncExternalStore } from "react";
import { KeymapSettings } from "../features/keymap/keymap-settings.js";
import { keepFocusInside, useDialogFocus } from "../hooks/use-dialog-focus.js";
import { formatShortcutText, type Platform } from "../lib/keys.js";
import {
  KEY_COMMANDS,
  KEY_GROUPS,
  getOverrides,
  shortcutText,
  subscribeOverrides,
  type KeyGroup,
  type KeyOverrides,
} from "../lib/keymap.js";

/**
 * 一条快捷键说明。
 *
 * 只列**真的能按**的键：文档《03-交互》§5 里还有 A/D 批准拒绝、Ctrl+R 重试、Ctrl+F 会话内查找
 * 等规划项，它们没有实现，写进速查浮层等于教用户按一个没反应的键。
 * 所以这张表跟着代码走，不跟着文档抄：命令行全部由 lib/keymap 的注册表生成。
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
 * 手写的三组：对话 / 审批 / 任务。
 *
 * 它们**不是注册表里的命令**——Enter 发送、Tab 在三个按钮之间移动、Esc 收起浮层，
 * 都是原生焦点与输入行为的约定，没有"改成别的键"这回事，所以留在手写表里。
 *
 * 全局组不在这里：它由 lib/keymap 的注册表生成（含用户改过的键），见 keymapGroups。
 */
export const KEYMAP_STATIC_GROUPS: readonly KeymapGroup[] = [
  {
    title: "对话",
    entries: [
      { label: "发送消息", shortcuts: ["Enter"] },
      { label: "换行", shortcuts: ["Shift+Enter"] },
      { label: "清空还没发出去的草稿（有草稿时）", shortcuts: ["Esc"] },
      { label: "唤起同事候选（群里打一个 @）", shortcuts: ["@"] },
      { label: "在候选里上下移动", shortcuts: ["ArrowUp", "ArrowDown"] },
      { label: "选中候选 / 收起候选", shortcuts: ["Enter", "Esc"] },
      // 「滚到这段对话的开头 / 结尾」不在这里了：它已经是注册表里的两条命令（固定不可改），
      // 由 keymapGroups 按组生成——手写一份会和注册表里那份漂移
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
 * 一行：一到多条命令的 id，外加没有单一命令名可借用时的那句人话。
 */
interface RegistryRow {
  readonly ids: readonly string[];
  /** 多条命令并成一行时的说明。单命令留空，直接借 KEY_COMMANDS 里的 label */
  readonly label?: string;
}

/**
 * 四颗直达键那一行没有单一命令名可借用，单独给它一句。
 *
 * 写成"直达：A / B / C / D"而不是"直接打开「A」/「B」…"：后者在 560px 面板里会被
 * 键帽列挤成两行，而断行恰好落在最后一个名字前面，看起来像少了一项。
 */
const DIRECT_ROW_LABEL = "直达：对话 / 任务 / 需要你 / 设置";

/**
 * 速查表里各组的行序（每行是一到多条命令的 id）。
 *
 * 为什么不是直接遍历 KEY_COMMANDS：那四颗直达键、字号三连在**速查表**里要并成一行
 * （并排记比记四次好扫读，也不至于把整张表撑出滚动条），而在**改键界面**里
 * 它们必须各占一行（要逐个改）。所以"表怎么摆"是这里的排版决定，
 * 键本身仍然全部来自注册表——用户改过的键照样立刻反映出来。
 */
const REGISTRY_ROWS: Readonly<Record<KeyGroup, readonly RegistryRow[]>> = {
  global: [
    { ids: ["open-palette"] },
    { ids: ["open-sessions", "open-tasks", "open-approvals", "open-settings-direct"], label: DIRECT_ROW_LABEL },
    { ids: ["open-settings"] },
    { ids: ["new-session"] },
    // 外壳级的键（preload 里接管）也进表：速查表的意义是"我把想按的键都忘了"，
    // 漏掉一条真能按的键，用户会以为它不存在
    { ids: ["new-window"] },
    { ids: ["toggle-theme"] },
    { ids: ["open-search"] },
    { ids: ["toggle-sidebar"] },
    { ids: ["open-keymap"] },
    { ids: ["font-larger", "font-smaller", "font-reset"], label: "字号：放大 / 缩小 / 恢复默认" },
  ],
  chat: [
    { ids: ["next-session", "prev-session"], label: "上一个 / 下一个对话" },
    { ids: ["focus-composer"] },
    { ids: ["copy-last-reply"] },
    { ids: ["export-session"] },
    { ids: ["stop-generation"] },
    // 虚拟化之后屏外的消息不在 DOM 里，原生 Home/End 到不了首尾，只能靠这两条命令
    { ids: ["scroll-to-start", "scroll-to-end"], label: "滚到这段对话的开头 / 结尾" },
  ],
  approval: [{ ids: ["open-approvals-center"] }],
  tasks: [{ ids: ["stop-running-task"] }],
};

/**
 * 手写条目的键帽：不是注册表命令的那些（Enter / Tab / Esc / @），没有"改成别的键"这回事。
 * 它们与注册表生成的行在同一个组里，排在命令行之后——先看"能改的"，再看"原生的"。
 */
function staticEntriesOf(title: string): readonly KeymapEntry[] {
  return KEYMAP_STATIC_GROUPS.find((group) => group.title === title)?.entries ?? [];
}

/**
 * 一组里由注册表生成的行。
 *
 * 为什么必须是生成的：用户改过键之后，速查表还写着出厂默认，等于教他按一个没反应的键。
 * 这里与命令面板宿主读的是同一份注册表，所以"能按的键"与"表上写的键"永远同源。
 */
function registryEntries(group: KeyGroup, overrides: KeyOverrides): KeymapEntry[] {
  /**
   * 表里的写法（Ctrl+K）而不是显示写法：平台差异交给渲染那一步的 formatShortcutText，
   * 同一份数据在 Mac 上只格式化一次，与手写三组走同一条路。
   */
  const textOf = (commandId: string): string => shortcutText(overrides, commandId, "other") ?? "—";
  return REGISTRY_ROWS[group].map((row) => {
    const first = row.ids[0];
    const label =
      row.label ??
      (first === undefined ? "" : (KEY_COMMANDS.find((command) => command.id === first)?.label ?? first));
    return { label, shortcuts: row.ids.map(textOf) };
  });
}

/**
 * Esc 不在注册表里：它是弹层自己的行为（useDialogFocus），没有可改的余地。
 * 但它确实能按，速查表漏掉它比漏掉一条命令更让人困惑——补在全局组最后。
 */
const ESC_ENTRY: KeymapEntry = { label: "关闭最上层的浮层", shortcuts: ["Esc"] };

/**
 * 四组：每组的命令行由注册表生成，原生键保持手写。
 *
 * 以前只有全局组是生成的，另外三组整组手写——于是"对话"组里那两条滚动的键
 * 与注册表里同名的命令各写一份，改一处忘一处。现在键这一列全部来自注册表。
 */
export function keymapGroups(overrides: KeyOverrides): readonly KeymapGroup[] {
  return KEY_GROUPS.map((group) => ({
    title: group.title,
    entries:
      group.id === "global"
        ? [...registryEntries("global", overrides), ESC_ENTRY]
        : [...registryEntries(group.id, overrides), ...staticEntriesOf(group.title)],
  }));
}

/**
 * 快捷键速查浮层（Ctrl+/）。
 *
 * 做成弹层而不是设置里的一页：用户按 Ctrl+/ 是因为"我现在想按某个键但忘了"，
 * 那一刻他在对话里，跳到设置页再跳回来会把上下文打断。
 *
 * 这个组件只负责"现在显示哪一份内容"：清单（KeymapList）与改键（KeymapSettings）。
 * 两份各自是一个完整弹层、**同一时刻只挂一个**——App 的 overlayOpenRef 也把速查浮层
 * 当成一层，在这里叠第二层会让一次 Esc 关两级。
 */
export function KeymapOverlay({
  platform,
  onClose,
}: {
  platform: Platform;
  onClose: () => void;
}): React.JSX.Element {
  const [customizing, setCustomizing] = useState(false);
  if (customizing) {
    return <KeymapSettings platform={platform} onBack={() => setCustomizing(false)} />;
  }
  return <KeymapList platform={platform} onClose={onClose} onCustomize={() => setCustomizing(true)} />;
}

/** 速查清单本体。独立成组件是为了让焦点钩子跟着它挂载/卸载，Esc 只归当前这一层 */
function KeymapList({
  platform,
  onClose,
  onCustomize,
}: {
  platform: Platform;
  onClose: () => void;
  onCustomize: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const overrides = useSyncExternalStore(subscribeOverrides, getOverrides, getOverrides);
  const groups = keymapGroups(overrides);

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

        {groups.map((group) => (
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
                        <kbd className="keymap__key">{formatShortcutText(text, platform)}</kbd>
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}

        <div className="settings__actions">
          <button type="button" className="btn btn--ghost" onClick={onCustomize} data-testid="keymap-customize">
            自定义快捷键
          </button>
          <button type="button" className="btn btn--ghost" onClick={onClose} data-testid="keymap-close">
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
