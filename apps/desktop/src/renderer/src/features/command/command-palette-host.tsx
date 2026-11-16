import { useEffect, useRef } from "react";
import type { AgentSummary } from "@hibot/protocol";
import { isEditableElement, matches, parseShortcut, platformOf } from "../../lib/keys.js";

/**
 * 命令面板宿主（本轮并行开发的接缝）。
 *
 * 现在只是"Ctrl+K 打开「对话」面板"的一段兼容代码：它的目的是把
 * **全局快捷键的归属**从 App 挪到这里，让命令面板这一支可以在自己的文件里
 * 把 Ctrl+K 换成真正的命令面板，而不用回头改 App。
 *
 * 契约：
 * - 打开状态、键位、渲染都归本组件；App 只负责挂载并给动作回调；
 * - 监听挂 document 捕获阶段（与 App 的全局键一致，局部 stopPropagation 吃不掉）；
 * - 输入法组词期间一律不响应（isComposing / keyCode 229）；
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
}

export function CommandPaletteHost(props: CommandPaletteHostProps): React.JSX.Element | null {
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const platform = platformOf(window.hibot.platform);
    const openPalette = parseShortcut("Ctrl+K");

    function onKey(event: KeyboardEvent): void {
      if (openPalette === null) return;
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const context = {
        platform,
        editable: isEditableElement(
          target === null ? null : { tagName: target.tagName, isContentEditable: target.isContentEditable },
        ),
      };
      if (!matches(event, openPalette, context)) return;
      event.preventDefault();
      // 桩行为：Ctrl+K 仍然打开「对话」面板的搜索，和之前一模一样
      propsRef.current.onOpenSessions();
    }

    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  return null;
}
