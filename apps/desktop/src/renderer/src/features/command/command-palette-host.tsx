import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSummary } from "@hibot/protocol";
import {
  isEditableElement,
  matches,
  parseShortcut,
  platformOf,
  type Shortcut,
} from "../../lib/keys.js";
import { toggleTheme } from "../../lib/theme.js";
import { CommandPalette } from "./command-palette.js";
import { buildCommandGroups } from "./sources.js";

/**
 * 命令面板宿主。
 *
 * 打开状态、全局快捷键、渲染都在这里；App 只负责挂载并给动作回调，
 * 所以这个文件会随着"能做什么"长大，而 App 不会。
 *
 * 契约（与 App 那套全局键一致）：
 * - 监听挂 document 捕获阶段：有些局部处理器会 stopPropagation（比如按 Esc 收 @ 联想），
 *   冒泡阶段拦不到，全局键就"在某个输入框里没反应"；
 * - 输入法组词期间（isComposing / keyCode 229）一律不响应；
 * - 回调放 ref：App 每来一个 token 都会重渲染并换新回调，
 *   把它们放进 effect 依赖会让监听每帧重挂一次。
 */
export interface CommandPaletteHostProps {
  agents: AgentSummary[];
  currentAgentId: string | null;
  onSelectAgent(agent: AgentSummary): void;
  /** 打开「对话」面板并定位到搜索框 */
  onOpenSessions(): void;
  onNewSession(): void;
  onOpenApprovals(): void;
  onOpenTasks(): void;
  onOpenSettings(): void;
  onOpenKeymap(): void;
  onNewBot(): void;
  /**
   * 面板开合的对外通知。
   *
   * App 用它把"命令面板开着"并进自己的 overlayOpenRef：那个 ref 决定
   * Ctrl+/ 与其它全局键在这个时刻该不该响应。不通知的话，面板开着按 Ctrl+/
   * 会在上面再叠一层速查浮层，一次 Esc 关掉两层。
   */
  onOpenChange?(open: boolean): void;
}

export function CommandPaletteHost(props: CommandPaletteHostProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const propsRef = useRef(props);
  propsRef.current = props;
  /** 打开状态的同步副本：监听只挂一次，闭包里读不到最新 state */
  const openRef = useRef(open);
  openRef.current = open;

  const platform = platformOf(window.hibot.platform);
  const close = useCallback(() => setOpen(false), []);

  // 开合只通知一次，别放进渲染体：App 那边 setState 会触发重渲染，写在这里就是死循环
  useEffect(() => {
    propsRef.current.onOpenChange?.(open);
  }, [open]);

  useEffect(() => {
    /** 先收起面板再执行：动作多半会打开另一个面板，两层叠着 Esc 会一次关掉两层 */
    const fromPalette = (action: () => void): (() => void) => () => {
      setOpen(false);
      action();
    };

    /**
     * 键位表。parseShortcut 写错会返回 null，那条就静默不存在——
     * 比抛错把整个渲染器打白屏好（和 App 里那份表一个口径）。
     */
    const bindings: { shortcut: Shortcut | null; run: () => void }[] = [
      { shortcut: parseShortcut("Ctrl+K"), run: () => setOpen((value) => !value) },
      { shortcut: parseShortcut("Ctrl+,"), run: fromPalette(() => propsRef.current.onOpenSettings()) },
      { shortcut: parseShortcut("Ctrl+N"), run: fromPalette(() => propsRef.current.onNewSession()) },
      { shortcut: parseShortcut("Ctrl+1"), run: fromPalette(() => propsRef.current.onOpenSessions()) },
      { shortcut: parseShortcut("Ctrl+2"), run: fromPalette(() => propsRef.current.onOpenTasks()) },
      { shortcut: parseShortcut("Ctrl+3"), run: fromPalette(() => propsRef.current.onOpenApprovals()) },
      { shortcut: parseShortcut("Ctrl+4"), run: fromPalette(() => propsRef.current.onOpenSettings()) },
      // 主题切完不关面板：用户常要连按几次在浅/深之间比较，关掉就等于每次都得重开
      { shortcut: parseShortcut("Ctrl+Shift+P"), run: () => toggleTheme() },
    ];

    function onKey(event: KeyboardEvent): void {
      // 输入法组词时的按键属于候选词，不能当快捷键
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const context = {
        // platform 在进程生命周期里不会变，首帧读到的那一份就是永远的那一份
        platform,
        editable: isEditableElement(
          target === null ? null : { tagName: target.tagName, isContentEditable: target.isContentEditable },
        ),
      };

      const binding = bindings.find(
        (item) => item.shortcut !== null && matches(event, item.shortcut, context),
      );
      if (binding === undefined) return;

      /**
       * 一次只开一层。
       *
       * 别的浮层开着（设置 / 任务 / 「需要你」/ 速查 / 启动向导）时这些键一个都不响应，
       * 否则会在设置上面再叠一层，按一次 Esc 两层一起关。
       * 面板自己开着不算：那时 Ctrl+1..4 就是"从面板跳去另一个面板"，和点一条动作等价。
       *
       * 判据靠 DOM 的 .settings / .onboarding：宿主拿不到 App 的 open 状态（改 App 不在本轮范围），
       * 而这两处正是所有模态的外层容器。
       */
      if (!openRef.current && document.querySelector(".settings, .onboarding") !== null) return;

      event.preventDefault();
      binding.run();
    }

    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  // 关着时连清单都不建：App 每来一个 token 都会重渲染，没必要为此现造十几个对象
  if (!open) return null;
  const groups = buildCommandGroups({ ...props, platform });
  return <CommandPalette groups={groups} onClose={close} />;
}
