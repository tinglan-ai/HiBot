import type { AgentSummary } from "@hibot/protocol";
import { formatShortcutText, type Platform } from "../../lib/keys.js";
import { toggleTheme } from "../../lib/theme.js";

/**
 * 命令面板里能做的事，全部来自宿主传进来的回调。
 *
 * 只有六个动作 + 一串 Bot + 一个"去对话里搜"——不是插件系统。
 * 这一层保持纯数据（拿到的是什么就摆什么，不拉接口、不读 DOM），
 * 所以排序和"打什么字能命中"都能在单测里钉死，不用起 Electron。
 */
export interface CommandAction {
  readonly id: string;
  readonly title: string;
  /** 右侧的状态或说明（"当前"、"能按内容搜消息"）；没有就空着 */
  readonly hint?: string;
  /** 右侧的键帽。已经按平台格式化好，面板直接渲染 */
  readonly shortcut?: string;
  /** 标题之外的别名：打"审批"要能命中「需要你」，打"配置"要能命中设置 */
  readonly keywords?: readonly string[];
  readonly run: () => void;
}

export interface CommandGroup {
  readonly id: string;
  readonly title: string;
  readonly actions: readonly CommandAction[];
}

/** 面板要用的一切，和 CommandPaletteHostProps 一一对应（外加平台，只影响键帽写法） */
export interface CommandSource {
  readonly agents: readonly AgentSummary[];
  readonly currentAgentId: string | null;
  readonly platform: Platform;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onOpenSessions: () => void;
  readonly onNewSession: () => void;
  readonly onOpenApprovals: () => void;
  readonly onOpenTasks: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenKeymap: () => void;
  readonly onNewBot: () => void;
}

/**
 * 三组：动作 / 跳到 / 上下文。
 *
 * 分组只解决"一眼看明白这是什么类别"，不参与排序——排序是整个列表拉平算的
 * （见 lib/command-rank）。按分组排会让回车跑错：搜一个 Bot 名字时，
 * 组序靠前的一条模糊命中的动作会压在这个 Bot 上面。
 *
 * 顺序也不是随手定的：空查询时它就是默认推荐顺序，"新建对话"排第一——
 * 打开面板最常做的事就是开个新话题。
 */
export function buildCommandGroups(source: CommandSource): CommandGroup[] {
  const key = (text: string): string => formatShortcutText(text, source.platform);

  const actions: CommandAction[] = [
    {
      id: "new-session",
      title: "新建对话",
      keywords: ["新会话", "换个话题", "聊天"],
      shortcut: key("Ctrl+N"),
      run: () => source.onNewSession(),
    },
    {
      id: "new-bot",
      title: "新建 Bot",
      keywords: ["同事", "人格", "agent", "智能体"],
      run: () => source.onNewBot(),
    },
    {
      id: "open-tasks",
      title: "打开任务中心",
      keywords: ["任务", "后台", "作业", "jobs"],
      shortcut: key("Ctrl+2"),
      run: () => source.onOpenTasks(),
    },
    {
      id: "open-approvals",
      title: "打开「需要你」",
      keywords: ["审批", "待办", "允许", "授权", "approval"],
      shortcut: key("Ctrl+3"),
      run: () => source.onOpenApprovals(),
    },
    {
      id: "open-settings",
      title: "打开设置",
      keywords: ["配置", "模型", "网关", "密钥", "偏好"],
      shortcut: key("Ctrl+4"),
      run: () => source.onOpenSettings(),
    },
    {
      id: "open-keymap",
      title: "快捷键速查",
      keywords: ["键盘", "键位", "帮助", "keymap"],
      shortcut: key("Ctrl+/"),
      run: () => source.onOpenKeymap(),
    },
    /**
     * 主题切换直接调 lib/theme 的 store，不经过 props。
     *
     * 主题是全局的、只有一个使用者（<html data-theme>），它不需要经过 App 的中转；
     * 塞进 props 反而要求 App 再持一份主题状态，两处就可能不一致。
     */
    {
      id: "toggle-theme",
      title: "切换浅色 / 深色",
      keywords: ["主题", "暗色", "夜间", "外观", "theme", "dark"],
      shortcut: key("Ctrl+Shift+P"),
      run: () => toggleTheme(),
    },
  ];

  // 每只 Bot 一条。没会话的 Bot 选了会现建一个，和左栏点它的行为一致
  const agentActions: CommandAction[] = source.agents.map((agent) => ({
    id: `agent:${agent.id}`,
    title: agent.name,
    keywords: ["同事", "bot", "切换"],
    ...(agent.id === source.currentAgentId ? { hint: "当前" } : {}),
    run: () => source.onSelectAgent(agent),
  }));

  /**
   * 「对话」面板是唯一能按内容搜历史消息的地方，而 Ctrl+K 现在是命令面板，
   * 所以它必须在这里留一个入口，否则搜消息这个能力就没有键盘入口了。
   */
  const contextActions: CommandAction[] = [
    {
      id: "open-sessions",
      title: "打开「对话」面板",
      hint: "能按内容搜消息",
      keywords: ["对话", "会话", "历史", "搜索", "消息", "sessions"],
      shortcut: key("Ctrl+K"),
      run: () => source.onOpenSessions(),
    },
  ];

  return [
    { id: "actions", title: "动作", actions },
    // 一只 Bot 都没有时不开一个空组：那会是一行标题下面什么都没有
    ...(agentActions.length === 0 ? [] : [{ id: "agents", title: "跳到", actions: agentActions }]),
    { id: "context", title: "上下文", actions: contextActions },
  ];
}
