import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AgentSummary } from "@hibot/protocol";
import { isEditableElement, matches, platformOf, type Shortcut } from "../../lib/keys.js";
import { getOverrides, resolveShortcuts, subscribeOverrides } from "../../lib/keymap.js";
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
  /** 首次 Ctrl+K 已由首屏轻量捕获器接住，宿主挂载时直接打开。 */
  initialOpen?: boolean;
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
  const [open, setOpen] = useState(props.initialOpen === true);
  const propsRef = useRef(props);
  propsRef.current = props;
  /** 打开状态的同步副本：监听只挂一次，闭包里读不到最新 state */
  const openRef = useRef(open);
  openRef.current = open;

  const platform = platformOf(window.hibot.platform);
  // 注册表是键位的唯一真相：用户在设置里改过键之后，这里的监听要跟着换，
  // 所以它必须进 effect 依赖（改一次重挂一次监听，比留着旧键让人困惑好）
  const overrides = useSyncExternalStore(subscribeOverrides, getOverrides, getOverrides);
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
     * 键位表：全部来自 lib/keymap 的注册表。
     *
     * 这里不再写死任何一个 "Ctrl+X"——写死的那份注定会和速查表、命令面板键帽漂移，
     * 而"用户改了键这里没跟着改"是最难查的一类 bug：界面写着新键，按下去没反应。
     * 某个键解析不出来时 resolveShortcuts 会退回默认，只有命令真的没有键才会是 null，
     * 那种情况这条静默不存在，比抛错把整个渲染器打白屏好。
     */
    const shortcuts = resolveShortcuts(overrides);
    const bind = (commandId: string, run: () => void): { shortcut: Shortcut | null; run: () => void } => ({
      shortcut: shortcuts[commandId] ?? null,
      run,
    });
    const bindings: { shortcut: Shortcut | null; run: () => void }[] = [
      bind("open-palette", () => setOpen((value) => !value)),
      bind("open-settings", fromPalette(() => propsRef.current.onOpenSettings())),
      bind("new-session", fromPalette(() => propsRef.current.onNewSession())),
      bind("open-sessions", fromPalette(() => propsRef.current.onOpenSessions())),
      bind("open-tasks", fromPalette(() => propsRef.current.onOpenTasks())),
      bind("open-approvals", fromPalette(() => propsRef.current.onOpenApprovals())),
      // 逗号键与 Ctrl+4 是同一个面板的两条路，各自是独立命令，可以分别改掉
      bind("open-settings-direct", fromPalette(() => propsRef.current.onOpenSettings())),
      // 主题切完不关面板：用户常要连按几次在浅/深之间比较，关掉就等于每次都得重开
      bind("toggle-theme", () => toggleTheme()),
    ];

    function onKey(event: KeyboardEvent): void {
      // 输入法组词时的按键属于候选词，不能当快捷键
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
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
  }, [overrides]);

  // 关着时连清单都不建：App 每来一个 token 都会重渲染，没必要为此现造十几个对象
  if (!open) return null;
  const groups = buildCommandGroups({ ...props, platform, overrides });
  return <CommandPalette groups={groups} onClose={close} />;
}
