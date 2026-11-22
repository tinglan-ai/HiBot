import { useEffect, useMemo, useRef, useState } from "react";
import { keepFocusInside, useDialogFocus } from "../../hooks/use-dialog-focus.js";
import { rankItems } from "../../lib/command-rank.js";
import type { CommandAction, CommandGroup } from "./sources.js";

/**
 * 结果上限。
 *
 * 面板最高 60vh，一条 32px，再多的条目只会让人往下滚——而"往下滚找东西"
 * 正是命令面板想替你省掉的事。筛到 12 条以内，用户更该做的是接着打一个字。
 */
const RESULT_LIMIT = 12;

const LIST_ID = "command-list";

/**
 * option 的 DOM id。
 *
 * action.id 里带冒号（agent:xxx），而 aria-activedescendant 的值会被当选择器用，
 * 统一折成连字符，后面谁要 querySelector 都不会踩坑。
 */
function optionId(action: CommandAction): string {
  return `command-option-${action.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

export interface CommandPaletteProps {
  readonly groups: readonly CommandGroup[];
  readonly onClose: () => void;
}

/**
 * 命令面板本体（Ctrl+K）。
 *
 * 一个输入框 + 一张筛过的动作表：打字就筛，回车就走。焦点始终留在输入框里，
 * 用 aria-activedescendant 表示"选中第几条"——把焦点移进列表的话，
 * 用户打得正顺的字就断了（和输入框里的 @ 联同一个道理）。
 */
export function CommandPalette({ groups, onClose }: CommandPaletteProps): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const inputRef = useRef<HTMLInputElement>(null);

  /**
   * 显式把焦点放进输入框。
   *
   * useDialogFocus 给的是"第一个可聚焦元素"，这里恰好也是输入框——但那是巧合，
   * 哪天在它前面加一个按钮，Ctrl+K 之后就得先 Tab 一次才能打字。意图写出来。
   */
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const { flat, blocks } = useMemo(() => {
    const groupTitleOf = new Map<string, string>();
    for (const group of groups) {
      for (const action of group.actions) groupTitleOf.set(action.id, group.title);
    }
    // 拉平后统一排序：回车永远执行"最像的那条"，分组不参与排队
    const ranked = rankItems(
      groups.flatMap((group) => group.actions),
      query,
    ).slice(0, RESULT_LIMIT);
    /**
     * 按名次渲染，组标题用"跑长"的方式插：连续同组的条目共用一个小标题。
     * 这样屏幕上的顺序和键盘上下移动的顺序完全一致——两块各排各的话，
     * 按一下 ↓ 光标会跳到屏幕另一头。
     */
    const sliced: { title: string; items: { action: CommandAction; index: number }[] }[] = [];
    ranked.forEach((action, index) => {
      const title = groupTitleOf.get(action.id) ?? "";
      const last = sliced[sliced.length - 1];
      if (last === undefined || last.title !== title) {
        sliced.push({ title, items: [{ action, index }] });
        return;
      }
      last.items.push({ action, index });
    });
    return { flat: ranked, blocks: sliced };
  }, [groups, query]);

  const total = flat.length;
  // 查询把列表筛短时索引要收回来，否则回车拿到 undefined
  const active = total === 0 ? -1 : Math.min(activeIndex, total - 1);
  const activeAction = active < 0 ? null : (flat[active] ?? null);

  /** 执行一条：先收起面板再动作。动作多半会打开另一个面板，叠着按 Esc 会一次关掉两层 */
  function run(action: CommandAction): void {
    onClose();
    action.run();
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    // Tab 不出面板（面板里只有一个输入框，循环之后等于原地不动）
    keepFocusInside(event);
    // 输入法组词时上下键与回车属于候选词，抢走等于把用户正在打的字弄乱
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (total === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      // 从屏幕上那一条算起（active 已经收进列表长度内），循环：末条按 ↓ 回到第一条
      setActiveIndex(((active < 0 ? 0 : active) + step + total) % total);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeAction !== null) run(activeAction);
    }
  };

  return (
    <div className="settings" data-testid="command-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel command__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-title"
        data-testid="command-palette"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* 面板没有可见标题（输入框本身就是标题），但对话框必须有可访问名字 */}
        <h2 className="command__title" id="command-title">
          命令面板
        </h2>
        <input
          ref={inputRef}
          className="command__input"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          // placeholder 不算名字：读屏只念"组合框"，用户得自己猜这是搜什么的地方
          aria-label="搜索动作"
          aria-expanded={total > 0}
          {...(activeAction === null
            ? {}
            : { "aria-controls": LIST_ID, "aria-activedescendant": optionId(activeAction) })}
          placeholder="输入动作、同事名字或面板名…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          data-testid="command-input"
        />

        {total === 0 ? (
          // 没结果时说句人话，别留一片空白；role=status 让读屏也知道"筛空了"
          <p className="command__empty" role="status" data-testid="command-empty">
            没有匹配的动作
          </p>
        ) : (
          <div
            className="command__list"
            id={LIST_ID}
            role="listbox"
            aria-label="可用动作"
            data-testid="command-list"
          >
            {blocks.map((block, blockIndex) => (
              <div
                className="command__group"
                key={`${block.title}-${blockIndex}`}
                role="group"
                aria-label={block.title}
                data-testid="command-group"
              >
                {/* 组标题是给眼睛分层的，读屏已经由 group 的 aria-label 说过了 */}
                <div className="command__group-title" aria-hidden="true">
                  {block.title}
                </div>
                {block.items.map(({ action, index }) => (
                  <div
                    key={action.id}
                    id={optionId(action)}
                    role="option"
                    aria-selected={index === active}
                    className={`command__option${index === active ? " command__option--active" : ""}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    // mousedown 而不是 click：点下去的瞬间输入框会先失焦，
                    // 某些情况下 DOM 已经变了，click 就等不到了
                    onMouseDown={(event) => {
                      event.preventDefault();
                      run(action);
                    }}
                    data-testid="command-option"
                  >
                    <span className="command__label">{action.title}</span>
                    {action.hint === undefined ? null : (
                      <span className="command__hint">{action.hint}</span>
                    )}
                    {action.shortcut === undefined ? null : (
                      <kbd className="command__key">{action.shortcut}</kbd>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}

        <div className="command__foot">
          <span className="command__foot-item">
            <kbd className="command__key">↑↓</kbd>选择
          </span>
          <span className="command__foot-item">
            <kbd className="command__key">Enter</kbd>执行
          </span>
          <span className="command__foot-spacer" aria-hidden="true" />
          <span className="command__foot-item">
            <kbd className="command__key">Esc</kbd>关闭
          </span>
        </div>
      </div>
    </div>
  );
}
