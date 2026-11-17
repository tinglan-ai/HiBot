import { useEffect, useState, useSyncExternalStore } from "react";
import { keepFocusInside, useDialogFocus } from "../../hooks/use-dialog-focus.js";
import { parseShortcut, type Platform } from "../../lib/keys.js";
import {
  KEY_COMMANDS,
  KEY_GROUPS,
  applyOverride,
  defaultShortcutText,
  describeConflict,
  getOverrides,
  resetAllOverrides,
  shortcutFromEvent,
  shortcutText,
  subscribeOverrides,
  type KeyCommand,
} from "../../lib/keymap.js";

/** 一行下面那一句红字：说清是哪条命令、为什么没改成 */
interface Notice {
  readonly commandId: string;
  readonly text: string;
}

/**
 * 改键弹层（HIB-132/134）。
 *
 * 从速查浮层的「自定义」进来，是**同一个位置换一份内容**：App 只挂了一个
 * <KeymapOverlay>，把两个弹层叠起来会让一次 Esc 关掉两层（那个坑 App 的
 * overlayOpenRef 专门在防）。所以这里的做法是"换视图"而不是"叠一层"——
 * 这里自己也用 useDialogFocus，只是关闭的方向是"退回速查表"。
 *
 * 改键的本质是录一次键盘事件：不是填输入框，也不是从下拉里挑。用户想的是
 * "我平时按哪两个键"，那就让他真的按一遍。
 */
export function KeymapSettings({
  platform,
  onBack,
}: {
  platform: Platform;
  /** 退回速查表（Esc 也走它） */
  onBack: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onBack);
  // 注册表是唯一真相：面板只读它、写它，不自己留一份副本，否则命令面板与速查表会各显示各的
  const overrides = useSyncExternalStore(subscribeOverrides, getOverrides, getOverrides);
  /** 正在录制哪一条命令；null = 没在录 */
  const [recording, setRecording] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    if (recording === null) return;

    function onKey(event: KeyboardEvent): void {
      // 输入法组词时的按键属于候选词，不能当快捷键
      if (event.isComposing || event.keyCode === 229) return;
      /**
       * Tab 是导航，不是"要录的键"：放它过去，顺便结束录制。
       * 拦住它的话键盘用户会被困在这一行里——连"改主意了走开"都做不到。
       */
      if (event.key === "Tab") {
        setRecording(null);
        return;
      }
      /**
       * 录制期间其余所有按键都归这里。
       *
       * 监听挂在 **window** 的捕获阶段而不是 document：App 的 Ctrl+/ 与命令面板的 Ctrl+K
       * 都挂在 document 的捕获阶段，window 比 document 更早拿到事件。不抢在前面的话，
       * 用户想录 Ctrl+K 会先把命令面板打开，按键根本进不来——冲突提示也就永远不会出现。
       */
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(null);
        return;
      }

      const commandId = recording;
      if (commandId === null) return;
      const result = shortcutFromEvent(event);
      // 只按了修饰键：还在等真正的键。不报错、不退出——用户正在按 Ctrl+…
      if (!result.ok && result.reason === "wait") return;

      setRecording(null);
      if (!result.ok) {
        setNotice({
          commandId,
          text:
            result.reason === "needs-modifier"
              ? "要带上 Ctrl 或 Alt：不带修饰键的键在输入框外会抢走打字。"
              : "这个组合没法当快捷键，换一个试试。",
        });
        return;
      }

      const shortcut = parseShortcut(result.text);
      const applied = shortcut === null ? null : applyOverride(commandId, shortcut);
      if (applied !== null && !applied.ok) {
        // 冲突不静默失败：写不进去就得在那一行下面说清被谁占了
        setNotice({
          commandId,
          text:
            applied.reason === "conflict"
              ? describeConflict(applied.conflict, platform)
              : "这条命令不支持改键。",
        });
        return;
      }
      setNotice(null);
    }

    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, platform]);

  function startRecording(commandId: string): void {
    setNotice(null);
    setRecording(commandId);
  }

  function restoreOne(command: KeyCommand): void {
    setNotice(null);
    setRecording(null);
    applyOverride(command.id, null);
  }

  function restoreAll(): void {
    setNotice(null);
    setRecording(null);
    resetAllOverrides();
  }

  // 只渲染有命令的组：一个只有标题、下面什么都没有的分组比少一组更让人困惑
  const groups = KEY_GROUPS.map((group) => ({
    id: group.id,
    title: group.title,
    commands: KEY_COMMANDS.filter((command) => command.group === group.id),
  })).filter((group) => group.commands.length > 0);

  const hasOverrides = Object.keys(overrides).length > 0;

  return (
    <div className="settings" data-testid="keymap-settings-backdrop" onClick={onBack}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--keymap"
        role="dialog"
        aria-modal="true"
        aria-labelledby="keymap-settings-title"
        data-testid="keymap-settings"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="keymap-settings-title">
          自定义快捷键
        </h2>
        {/* 一整句写在一行里：JSX 会把源码里的换行折成空格，中文正文里凭空多出一个空格 */}
        <p className="settings__intro">点「改」之后按下新的组合键，改完立刻生效（不用重启）。同一个组合只能被一条命令占用，撞上了这里会说明被谁占着，键保持原样。</p>

        {groups.map((group) => (
          <section
            className="keymap__group"
            key={group.id}
            aria-label={group.title}
            data-testid="keymap-settings-group"
          >
            <h3 className="keymap__title">{group.title}</h3>
            <div className="keymap__list">
              {group.commands.map((command) => {
                const text = shortcutText(overrides, command.id, platform);
                const isRecording = recording === command.id;
                return (
                  <div className="keymap__item" key={command.id} data-testid={`keymap-row-${command.id}`}>
                    <div className="keymap__row keymap__row--setting">
                      <span className="keymap__label">{command.label}</span>
                      {isRecording ? (
                        <span
                          className="keymap__recording"
                          role="status"
                          data-testid={`keymap-recording-${command.id}`}
                        >
                          按下新键…（Esc 取消）
                        </span>
                      ) : (
                        <kbd className="keymap__key" data-testid={`keymap-key-${command.id}`}>
                          {text ?? "—"}
                        </kbd>
                      )}
                      {command.customizable ? (
                        <span className="keymap__actions">
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            onClick={() => startRecording(command.id)}
                            // 同名按钮有十几颗，读屏要能念出"改的是哪一条"
                            aria-label={`改「${command.label}」的快捷键`}
                            data-testid={`keymap-edit-${command.id}`}
                          >
                            改
                          </button>
                          <button
                            type="button"
                            className="btn btn--text btn--sm"
                            onClick={() => restoreOne(command)}
                            // 没改过的行禁用而不是隐藏：每行按钮的位置固定，Tab 顺序不会跳
                            disabled={overrides[command.id] === undefined}
                            aria-label={`把「${command.label}」恢复成默认（${defaultShortcutText(command.id, platform) ?? "默认键"}）`}
                            data-testid={`keymap-reset-${command.id}`}
                          >
                            恢复默认
                          </button>
                        </span>
                      ) : (
                        // 不可改的行也占住按钮那一列（空 span 不画东西），
                        // 键帽才能和上面那些行对齐成一竖列——扫读靠的就是这一列
                        <span className="keymap__actions" aria-hidden="true" />
                      )}
                    </div>
                    {command.customizable ? null : (
                      <p className="keymap__fixed" data-testid={`keymap-fixed-${command.id}`}>
                        {command.fixedReason}
                      </p>
                    )}
                    {notice?.commandId === command.id ? (
                      <p className="keymap__notice" role="alert" data-testid={`keymap-error-${command.id}`}>
                        {notice.text}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ))}

        <div className="settings__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={restoreAll}
            disabled={!hasOverrides}
            data-testid="keymap-reset-all"
          >
            全部恢复默认
          </button>
          <button type="button" className="btn" onClick={onBack} data-testid="keymap-settings-back">
            返回速查表
          </button>
        </div>
      </div>
    </div>
  );
}
