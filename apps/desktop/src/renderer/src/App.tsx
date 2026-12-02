import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type {
  AgentSummary,
  ApprovalSummary,
  GrantSummary,
  SearchHit,
  TaskSummary,
  SessionSummary,
  SkillSummary,
} from "@hibot/protocol";
import { type ApprovalView, createClient } from "./lib/client.js";
import { briefError, errorText } from "./lib/error.js";
import { isEditableElement, matches, platformOf } from "./lib/keys.js";
import {
  applyMotionPreference,
  readMotionPreference,
  writeMotionPreference,
  type MotionPreference,
} from "./lib/motion.js";
import { applyMention, matchMentionTargets, mentionQueryAt, type MentionTarget } from "./lib/mentions.js";
import { applySkillInvocation, matchSkillTargets, skillInvocationQueryAt } from "./lib/skill-invocation.js";
import {
  drain,
  EMPTY_OUTBOX,
  enqueue,
  OUTBOX_LIMIT,
  type DiscardedSend,
  type DrainResult,
  type Outbox,
} from "./lib/outbox.js";
import { canRetryAgain, planSendFailure, retryLabel, type RetryAction } from "./lib/retry.js";
import { exportFileName, sessionTitle } from "./lib/sessions.js";
import { copyText } from "./lib/clipboard.js";
import { getOverrides, resolveShortcuts, subscribeOverrides } from "./lib/keymap.js";
import { toggleTheme } from "./lib/theme.js";
import { archiveCountLabel } from "./lib/count-label.js";
import { onOpen } from "./lib/ui-events.js";
import { formatLastActive } from "./lib/time.js";
import { chatReducer, initialChatState, messageText, pendingMessages } from "./state/chat.js";
import { ArchiveIcon, SearchIcon } from "./components/ui/icons.js";
import { DelayedSkeleton, EmptyState, ErrorState, Skeleton } from "./components/feedback.js";
import { OfflineBanner, type OfflinePhase } from "./components/offline-banner.js";
import { PanelBoundary } from "./components/panel-fallback.js";
import {
  LazyApprovalsPanel,
  LazyArchivedPanel,
  LazyBotFormModal,
  LazyCommandPaletteHost,
  LazyGroupCreateModal,
  LazyKeymapOverlay,
  LazyMemoryPanel,
  LazyOnboardingWizard,
  LazySessionsPanel,
  LazySettingsPanel,
  LazyTasksPanel,
  NO_PANELS_LOADED,
  PANEL_PRELOAD,
  mountablePanel,
  preloadCommandPaletteHost,
  withPanel,
  type LoadedPanels,
  type PanelKey,
} from "./components/lazy-panels.js";
import {
  normalizeResume,
  readOnboarding,
  shouldShowOnboarding,
  writeOnboarding,
  type OnboardingDraft,
} from "./features/onboarding/onboarding-state.js";
import { ErrorBar } from "./features/chat/components/error-bar.js";
import { useApprovalNotifications } from "./hooks/use-approval-notifications.js";
import { useVirtualList, type VirtualAnchor } from "./hooks/use-virtual-list.js";
import { ApprovalCard } from "./features/approvals/components/approval-card.js";
import { BotAvatar } from "./features/bots/components/bot-avatar.js";
import { ArchiveConfirm } from "./features/bots/components/archive-confirm.js";
import type { BotFormTarget } from "./features/bots/components/bot-form-modal.js";
import { MessageRow, PendingRow } from "./features/chat/components/message-row.js";
import { TypingIndicator } from "./features/chat/components/typing-indicator.js";

/**
 * 首屏同步 / 弹层懒加载的分界线。
 *
 * 同步侧的：左栏 Bot 列表、消息流、输入框、顶栏，以及会话底部那张审批卡
 * （它跟消息一起出现，等到点开才加载等于首屏缺一块）。
 * 懒加载的：设置、审批中心、任务中心、对话、Bot 表单、群聊创建、已归档、
 * 快捷键速查——只有用户主动点开时才需要，清单见 components/lazy-panels.ts。
 *
 * ArchiveConfirm 留在同步侧：它只由左栏那个图标按钮打开，代码不到 2KB，
 * 而"归档确认"是误触代价最高的一层——为它多一次本地读取不值得。
 */

/**
 * 本窗口的 Electron 编号（preload 启动时同步问主进程要的，见 preload/index.ts）。
 *
 * 只用在根元素的 data-window-id 上：多窗口调试与 E2E 靠它分辨"这是哪一扇"。
 * 类型就地声明而不去扩 env.d.ts：那是渲染器的公共桥面，而窗口编号只有这一处用得上。
 */
const WINDOW_ID = (window.hibot as unknown as { readonly windowId?: number | null }).windowId ?? null;

type Conn = "connecting" | "online" | "offline";

/** 首屏与每次「加载更早」的条数：50 条在 760px 宽下约两三屏，翻页感不重、首屏也快 */
const MESSAGE_PAGE_SIZE = 50;

/** 距底小于这个值算"贴着底"：新消息继续跟随；超过就认为用户在往上翻，不再抢底 */
const STICK_THRESHOLD_PX = 200;

/**
 * 绿灯停留时长。
 *
 * 2 秒够看清「已恢复连接 · 已发出 2 条」，又不至于让一条已经过时的横条
 * 一直占着正文上面的 28px。它只是个确认，不是状态。
 */
const RECOVERED_HIDE_MS = 2000;

/**
 * 一次待执行的滚动修正。
 *
 * 必须在同一帧布局完成后做，且区分三种来源：加载更早要按高度差补偿，
 * 切会话要恢复上次位置，首次进入/刷新要贴底。混在一起会互相覆盖。
 */
type PendingScroll =
  | { kind: "bottom" }
  | { kind: "restore"; scrollTop: number; atBottom: boolean }
  | { kind: "prepend"; prevHeight: number; prevScrollTop: number; anchor: VirtualAnchor | null };

/**
 * 发完把焦点还给输入框——但只在"用户没去点别处"的时候。
 *
 * 发送是异步的（等宿主返回），等待期间用户完全可能已经在点某条消息的「复制」、
 * 或者 Tab 到了别处。无条件 focus() 会把他刚点的东西顶掉：复制按钮的 :focus-within
 * 一没，按钮就消失，人以为没点上。E2E 里这条是随机红的（点了复制、焦点被抢回输入框）。
 */
function refocusComposer(input: HTMLTextAreaElement | null): void {
  if (input === null) return;
  const active = document.activeElement;
  if (active === null || active === document.body || active === input) input.focus();
}

/**
 * 被放弃的那几条为什么没发出去。
 *
 * 重复的原因只说一次：同一段对话里连发几句被同一个 413 挡住是常态，
 * 把同一句话印三遍只会把这条提示撑成三行，看着像三个不同的问题。
 */
function discardsReason(entries: readonly DiscardedSend[]): string {
  return [...new Set(entries.map((entry) => briefError(entry.reason, 120)))].join("；");
}

/**
 * 正文错误态的依据：一条「没能读到」只属于**当前这段对话**。
 *
 * 「新建对话」会先把当前会话摘掉（sessionId 置空）再去建新的，这段窗口里正文没有对象可读——
 * 手上留着的那条错误说的是上一段对话。照原样挂上去就是个没有出口的假错误：
 * 用户看到「没能读到这段对话」，而既没有这段对话可重读，也没有任何能点的东西
 * （onRetry 只能给 undefined，ErrorState 便不画按钮），只能关面板重来。
 *
 * 所以没有当前会话时这条错误不成立、不显示。真正读失败的那一次一定已经有 sessionId——
 * loadSession 先落 id 再发请求（见那里的注释），所以"错误态可见"与"有对话可重读"永远同时成立，
 * 「重试」也就永远在，点了真的重读。
 */
export function chatLoadErrorFor(sessionId: string | null, error: string | null): string | null {
  return sessionId === null ? null : error;
}

/**
 * App 亲手响应的命令 id（其余带修饰键的全局命令归 <CommandPaletteHost>）。
 *
 * 放成常量而不是散在 if 里：加一条命令时要能一眼看到"这条到底谁管"——
 * 两处都挂同一个键等于一次按键两件事，Ctrl+K 当初就是这么与面板分家的。
 */
const APP_KEY_COMMANDS: readonly string[] = [
  "open-search",
  "open-sessions",
  "open-tasks",
  "open-approvals",
  "open-settings-direct",
  "open-settings",
  "toggle-theme",
  "new-session",
  "toggle-sidebar",
  "font-larger",
  "font-smaller",
  "font-reset",
  "next-session",
  "prev-session",
  "focus-composer",
  "copy-last-reply",
  "export-session",
  "open-approvals-center",
  "stop-running-task",
];

/**
 * 字号档位的出厂值，与 styles/00-tokens.css 里那九个 --text-* 一一对应。
 *
 * 为什么照令牌改而不是改 documentElement 的 font-size：整套样式用的是 px 令牌，
 * 没有 rem，改根字号一个字都不会动。只动字号这一组、不动间距与头像尺寸——
 * "字太小"是读的问题，放大整个界面会把布局也一起挤坏。
 */
const TEXT_TOKENS: readonly (readonly [name: string, px: number])[] = [
  ["--text-2xs", 11],
  ["--text-xs", 12],
  ["--text-sm", 13],
  ["--text-base", 14],
  ["--text-md", 16],
  ["--text-lg", 20],
  ["--text-xl", 24],
  ["--text-2xl", 32],
  ["--text-3xl", 40],
];

/** 字号档位：0 = 小、1 = 出厂、2/3 = 大。不做连续缩放——字号只有"看得清"与"看得更清"两档有用 */
const FONT_STEPS: readonly number[] = [0.875, 1, 1.125, 1.25];
const DEFAULT_FONT_STEP = 1;

/** 一档字号对应的倍率。越界一律当出厂档：坏状态不该把正文放到看不清 */
function fontScaleOf(step: number): number {
  return FONT_STEPS[step] ?? 1;
}

/** 按倍率把 px 缩放成一位小数，免得写出一串 16.875px 这种难读的值 */
function scaledPx(px: number, scale: number): string {
  return `${Math.round(px * scale * 10) / 10}px`;
}

/**
 * 两处**写死 px** 的字号：正文 .msg__text 与输入框 .composer__input（都在组件 CSS 里，
 * 不在 `--text-*` 令牌上）。只改令牌的结果是"面板里的字变大了、你正在读的那段回复没变"——
 * 那不是字号设置，那是半坏。这一轮的写作用域不含组件样式表，所以补一张**只含字号**的
 * 运行时样式表把这两处接到档位上：它不新增任何排版规则，回到出厂档时表达式正好等于原值。
 */
const FONT_OVERRIDE_CSS =
  ".msg__text, .composer__input { font-size: calc(14.5px * var(--font-scale, 1)); line-height: calc(24px * var(--font-scale, 1)); }";

let fontOverrideInjected = false;

function ensureFontOverride(): void {
  if (fontOverrideInjected) return;
  fontOverrideInjected = true;
  const style = document.createElement("style");
  style.dataset["hibot"] = "font-scale";
  style.textContent = FONT_OVERRIDE_CSS;
  // 追加在最后：与组件 CSS 同选择器优先级时，后出现的赢
  document.head.append(style);
}

/**
 * 把第 step 档字号落到 DOM 上：`--text-*` 令牌 + `--font-scale`（给那两处写死的 px 用）。
 *
 * 为什么改令牌就够大部分界面：样式表里 212 处读 `--text-*`（面板、按钮、标签、卡片），
 * body 的基础字号也读它（00-tokens.css），所以正文区里"没写字号"的字跟着一起变。
 *
 * 回到出厂档时把内联属性删掉，让样式表重新说了算（否则 DevTools 里会留下一串
 * 与出厂值相同的内联覆盖，下一个查字号问题的人会以为它们另有来源）。
 */
function applyFontStep(step: number): void {
  const scale = fontScaleOf(step);
  ensureFontOverride();
  const root = document.documentElement.style;
  for (const [name, px] of TEXT_TOKENS) {
    if (scale === 1) root.removeProperty(name);
    else root.setProperty(name, scaledPx(px, scale));
  }
  if (scale === 1) root.removeProperty("--font-scale");
  else root.setProperty("--font-scale", String(scale));
}

/** 错误条 + 它对应的动作。error 一起存：避免旧动作挂到一条新错误上 */
interface RetryPlan {
  error: string;
  action: RetryAction;
}

export function App(): React.JSX.Element {
  const client = useMemo(() => createClient(window.hibot.origin, window.hibot.token), []);
  const [conn, setConn] = useState<Conn>("connecting");
  /**
   * 断网期间排队待发的消息（《03-交互》§4.4）。
   *
   * 只放内存，不落 localStorage：跨进程重启的语义要单独定义（重启后还算待发吗、
   * 算哪个会话的、宿主换了实例还认不认这些幂等键）。留个半成品比不做更糟——
   * 用户会以为它可靠，而它只是"有时候会记得"。
   */
  const [outbox, setOutbox] = useState<Outbox>(EMPTY_OUTBOX);
  /**
   * 待发气泡上的"入队时刻"。
   *
   * 不塞进 OutboxItem：那个类型连同 enqueue/drain 的语义在 lib/outbox.ts 里被单测钉住了，
   * 为了界面上的一个时间戳去改它，等于让纯逻辑替渲染背一笔账。
   */
  const outboxAtRef = useRef<Map<string, number>>(new Map());
  /**
   * 上一次补发停在哪一条（null = 没卡住）。
   *
   * 只有这一条标「发送失败」，后面那几条仍是「待发送」——它们只是排在后面，还没轮到。
   */
  const [outboxFailedId, setOutboxFailedId] = useState<string | null>(null);
  /**
   * 永久失败（4xx：这条请求本身不可能成功）因而被放弃的消息。
   *
   * 队列是"待发"的意思，装不下再也发不出去的东西；可是用户写的话不能就这么没了痕迹——
   * 它们留在这里，界面上有一条说明加一个「重新发送」。这是"不静默丢数据"的底线。
   */
  const [discarded, setDiscarded] = useState<readonly DiscardedSend[]>([]);
  /**
   * 恢复提示（绿条）里那个"已发出几条"。null = 不显示。
   *
   * 存数字而不是 boolean：恢复那一刻是用户核对"我排的几句到底走没走"的唯一时机，
   * 只说一句「已恢复连接」等于什么都没说。
   */
  const [recovered, setRecovered] = useState<number | null>(null);
  /**
   * 用户把黄条关掉了。
   *
   * 只压住**这一次**断线的提示，连恢复的绿条一起压——他刚说了别烦我。
   * 但下一次真的又断了要重新出现（见下面的连接跳变 effect），
   * 否则这个提示一次被关就永远沉默，等于没有。
   */
  const [bannerHidden, setBannerHidden] = useState(false);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  /** 左栏搜索：只过滤显示，不改变当前选中 */
  const [botQuery, setBotQuery] = useState("");
  const [currentAgentId, setCurrentAgentId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [draft, setDraft] = useState("");
  /**
   * @ 联想的三块状态。
   *
   * caret 单独存而不是每次读 inputRef.selectionStart：候选列表要按"光标前那一段"
   * 算，而 React 重渲染时读 DOM 里的 selectionStart 是上一次的（受控 textarea
   * 的值还没写回去）。键盘操作移动光标时也要跟着更新。
   */
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  // 按 Esc 关掉之后不该立刻又被算出来：等用户再敲一个字才重新出现
  const [mentionHidden, setMentionHidden] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const [skillPickerHidden, setSkillPickerHidden] = useState(false);
  const [enabledSkills, setEnabledSkills] = useState<SkillSummary[]>([]);
  const [settingsSection, setSettingsSection] = useState<"providers" | "usage" | "context" | "skills" | null>(null);
  // 发送状态绑在会话上：切到别的 Bot 时按钮不能还挂着"停止"，那是上一个 Bot 的回合
  const [sendingFor, setSendingFor] = useState<string | null>(null);
  /**
   * 正在看哪个 Bot 的记忆（null = 关着）。
   *
   * 存 agentId 而不是布尔：面板打开时用户可能切了 Bot，布尔会让面板"跟着换人"——
   * 而记忆属于"刚才那个同事"，忽然换掉等于用户正读的页面自己变了内容。
   */
  const [memoryAgentId, setMemoryAgentId] = useState<string | null>(null);
  // 「对话」面板：同一个 Bot 下的多个会话（一个话题一个），false = 面板关着
  const [sessionsOpen, setSessionsOpen] = useState(false);
  /** Ctrl+K 进来时把焦点放进面板的搜索框；从顶栏点进来时按普通顺序走 */
  const [sessionsFocusSearch, setSessionsFocusSearch] = useState(false);
  /** 快捷键速查浮层（Ctrl+/） */
  const [keymapOpen, setKeymapOpen] = useState(false);
  /**
   * 已经到货的面板组件。
   *
   * 为什么不交给 React.lazy 自己挂：lazy 第一次渲染必然挂起，重试被排到"下一帧"
   * 那个任务里——空载 30-40ms，窗口不可见时 300ms（取证与实测见 components/lazy-panels.ts）。
   * 到货后在这里换一次 state 并用 flushSync 渲染，面板就挂在"模块求值完"的
   * 同一个微任务里，与帧率无关。
   */
  const [panels, setPanels] = useState<LoadedPanels>(NO_PANELS_LOADED);
  /**
   * 动效偏好（HIB-129）。
   *
   * 初值从 localStorage 读。首帧的 `data-motion` 由 main.tsx 在挂载前就打好——
   * 等这个 effect 会晚一帧，面板淡入已经播出去了。这里负责的是"改了之后跟着变"。
   */
  const [motion, setMotion] = useState<MotionPreference>(() => readMotionPreference(window.localStorage));
  // 新建群聊弹层。群里至少要有两个 Bot——一个人不叫群聊
  const [groupOpen, setGroupOpen] = useState(false);
  // 任务中心：面板关着也要 5 秒拉一次，否则用户发现不了"它还在跑"
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [tasksOpen, setTasksOpen] = useState(false);
  /**
   * 任务列表的四态（HIB-153）。
   *
   * loaded 记"有没有成功拉到过一次"而不是"此刻在不在请求"：列表每 5 秒轮询，
   * 用后者会让任务面板每轮都闪一下骨架。error 单独记——失败时 tasks 还是空数组，
   * 把空数组画成「还没有任务」就是假空态。
   */
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksError, setTasksError] = useState<string | null>(null);
  // 点了停止、进程还没退出的任务：按钮要显示"停止中"，不能让人连点
  const [stoppingTasks, setStoppingTasks] = useState<ReadonlySet<string>>(() => new Set());
  // 当前会话对象。顶栏那个按钮要显示标题，而 agent.sessionId 只是一个 id：
  // 新建和从面板切换时手里有对象，只有按 agent.sessionId 恢复时先是 null（标题兜底「新对话」，
  // 打开一次面板就会按列表校正）
  const [currentSession, setCurrentSession] = useState<SessionSummary | null>(null);
  /**
   * 正在拉这个会话的历史。
   *
   * 加载完成前不能发消息：切过去之后 sessionId 立刻有了，但 listMessages 还没回来；
   * 这期间发出去的消息会在迟到的 reset 里被整体覆盖掉——用户看着自己刚说的话消失，
   * 而库里其实有。宁可让输入框多等几百毫秒。
   */
  const [loadingSession, setLoadingSession] = useState(false);
  /**
   * 这段对话的历史没读到（HIB-153）。
   *
   * 与"这个对话确实还没聊过"必须分开：以前拉历史失败也只剩一个空消息区，
   * 正文照旧写「跟「小周」说点什么」——用户以为记录没了，其实只是这次没读到。
   * 单独记一份而不是塞进 state.error：错的是"读历史"，不是这一回合的对话，
   * 它要带重试按钮、要占正文的位置，而不是缩在输入框上面的一条红字里。
   */
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null);
  /** 当前会话是否还有更早的消息；false 时「加载更早」直接不渲染 */
  const [hasMore, setHasMore] = useState(false);
  /** 当前已加载的最早一条消息的 seq，翻页游标；空会话为 null */
  const [oldestSeq, setOldestSeq] = useState<number | null>(null);
  /** 正在翻上一页：按钮禁用，防止连点发出两个 before 相同的请求 */
  const [loadingOlder, setLoadingOlder] = useState(false);
  /** 用户往上翻了（距底 >200px）：显示「回到最新」 */
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  // null = 弹层关着。编辑要带上那一条 Agent，新建不需要目标
  const [botFormTarget, setBotFormTarget] = useState<BotFormTarget | null>(null);
  // 「需要你」面板：跨会话的待审批 + 已记住的授权。放在 App 里而不是面板里，
  // 因为顶栏那个数字徽标要用同一个来源，两个地方各拉一次迟早显示不一致
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [pending, setPending] = useState<ApprovalSummary[]>([]);
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  /**
   * 已记住的授权拉到了没有、这次失败的原因。
   *
   * 与待办分开记：授权是面板下半段的次要信息，失败不该把整个面板打成错误态；
   * 但它同样不能说假话——读失败时「已记住的授权（0）」和「还没有记住任何授权」
   * 会让用户以为"总是允许"全没了，而库里可能还有一堆。
   */
  const [grantsLoaded, setGrantsLoaded] = useState(false);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  // 面板里的操作错误要显示在面板里：它压在上面时，对话区的红字用户根本看不到
  const [approvalsActionError, setApprovalsActionError] = useState<string | null>(null);
  /**
   * 待办列表拉到了没有（HIB-153）。
   *
   * 以前失败被静默吞掉、pending 停在空数组上：面板于是写「暂无待办」、徽标不亮，
   * 而审批还在库里等人点头。失败必须能被面板说出来。
   */
  const [approvalsLoaded, setApprovalsLoaded] = useState(false);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  // 归档相关。archiveTarget 存整个 Bot 而不只是 id：确认层的标题要写名字和头像
  const [archiveTarget, setArchiveTarget] = useState<AgentSummary | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  // 左栏那个「已归档（N）」的数字取自这里，所以首屏就要拉一次，不能等点开才知道
  const [archived, setArchived] = useState<AgentSummary[]>([]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  /** 「已归档」面板的四态（HIB-153）：口径与任务列表相同，见 tasksLoaded */
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [archivedError, setArchivedError] = useState<string | null>(null);
  /**
   * 窄窗抽屉（<900px）。
   *
   * 只在窄窗有意义：宽窗的左栏是常驻的，这颗开关由 CSS 藏起来，这个状态没人读。
   * "窄不窄"交给媒体查询而不是 JS 里的 matchMedia——抽屉与常驻是同一份 DOM、两套样式，
   * 再加一个断点判断就多出一份会和样式表打架的真相（窗口拖过 900px 时谁说了算）。
   */
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /**
   * 宽窗下把左栏收起来（Ctrl+B）。
   *
   * 与上面那个抽屉是两件事：抽屉只在窄窗存在（<900px），收起是宽窗下的选择。
   * 宽窗 CSS 用 data-collapsed 收缩侧栏，窄窗仍由抽屉状态控制。
   */
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  /** 字号档位（见 FONT_STEPS）。默认出厂档，不改就是样式表里的原值 */
  const [fontStep, setFontStep] = useState(DEFAULT_FONT_STEP);
  /**
   * 命令面板开着没有。
   *
   * 它自己的开合状态在 <CommandPaletteHost> 里（面板内容会随功能一直长，
   * App 不该跟着长），App 只留一份**只读镜像**：全局 Esc 分层与 Ctrl+/
   * 要靠它知道"现在最上面那层是面板"，否则会一次关两层。
   */
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteRequested, setPaletteRequested] = useState(false);

  // null = 还没问过宿主。未配置时首屏要给引导，否则用户对着一个"能打字但发不出去"的框发愣
  const [modelReady, setModelReady] = useState<boolean | null>(null);
  /**
   * 模型是宿主注入的（开发/E2E 的 mock）。
   *
   * 与 modelReady 分开：注入时"用户没配网关"不代表不能聊，首屏据此不弹启动向导。
   * 老宿主不返回这个字段，undefined 当 false——行为与以前一致。
   */
  const [modelInjected, setModelInjected] = useState(false);
  /**
   * 左栏列表的加载状态（HIB-052）。
   *
   * 债务表点名的那条假空态就出在这里：listAgents 失败一次之后 agents 仍是空数组，
   * 而界面把"空数组"画成「没有 Bot」——数据其实在库里，只是这次没拉到。
   * 所以失败必须单独记一份，并且给重试入口。
   */
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  /**
   * 启动向导的进度。
   *
   * 初值从 localStorage 读（密钥不在这里，只有"已配置"这个事实，见 onboarding-state）。
   * 每次改都写回去：用户随时可能直接关掉窗口，等到"下一步"再存就已经晚了。
   */
  const [onboarding, setOnboarding] = useState<OnboardingDraft>(() =>
    readOnboarding(window.localStorage),
  );
  /** 向导是否开着。开着时主界面照常挂载（SSE 要一直连），只是被盖住 */
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  /**
   * 当前会话是否贴底。放 ref 而不是 state：滚动事件很密，每次 setState 都会重渲染整个聊天区；
   * 而布局 effect 只需要"最新值"，不需要触发渲染。
   */
  const stickToBottomRef = useRef(true);
  /** loadingOlder 的同步副本：state 更新是异步的，连点两下按钮时第二次仍会读到 false */
  const loadingOlderRef = useRef(false);
  /** 下一次布局完成后要做的滚动修正；null = 普通消息到达 */
  const pendingScrollRef = useRef<PendingScroll | null>(null);
  /**
   * 当前错误条是不是"连接断了"造成的。
   *
   * 重连成功时只该清这一类：原来是无条件清，于是任何与连接无关的失败
   * （库写不进去、网关报错）只要赶上一次重连就被擦掉，用户看不到任何说明。
   */
  const connErrorRef = useRef<string | null>(null);
  /** 每个会话离开时的 scrollTop 与是否贴底，切回来原样恢复 */
  const scrollMemoryRef = useRef<Map<string, { scrollTop: number; atBottom: boolean }>>(new Map());
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /**
   * 错误条外面的焦点落点。
   *
   * 待发气泡点「发送失败」要"去看为什么"，而错误条自己不可聚焦、还躺在滚动区底部。
   * 给它套一个 tabIndex=-1 的壳，focus() 会顺手把它滚进视野，读屏也会念出原因。
   */
  const errorBarRef = useRef<HTMLDivElement>(null);
  /** 抽屉容器与顶栏那颗开关：焦点在两者之间往返（见下面的 effect） */
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  // 事件流只订阅一次，当前会话靠 ref 取：切 Bot 时重建订阅会把正在流式的连接掐掉
  const activeSessionRef = useRef<string | null>(null);
  /** 上一次的连接状态：离线队列只在"离线 → 在线"这一次跳变上发车，不按 conn 的值反复跑 */
  const prevConnRef = useRef<Conn>("connecting");
  /** 曾经断过线（黄条要用它区分"启动中"和"重连中"：两者都是 connecting，但只有后者该出声） */
  const everOfflineRef = useRef(false);
  // 连点两个 Bot 会并发载入两次，只有最后一次允许写进界面
  const loadSeqRef = useRef(0);
  // 发送状态也留一份 ref：selectAgent 是异步回调，从闭包读 state 会读到切会话之前的旧值
  const sendingForRef = useRef<string | null>(null);
  // 会话 → 正在流式的消息 id。切走的会话还在产字，而历史接口不返回"正在输出"，
  // 这个标记只能由界面自己按事件记着，切回来才恢复得出光标
  const streamingRef = useRef<Map<string, string>>(new Map());
  /**
   * 上一条发出去的草稿与它的幂等键。
   *
   * 同一条草稿重试必须复用同一个 clientMessageId：网络超时但宿主其实已经处理过时，
   * 换个新 id 重发等于"再执行一遍"——写/删会被做两次。宿主已经按 id 拒绝重复，
   * 前提是客户端别自己换号。
   */
  const pendingSendRef = useRef<{ text: string; id: string } | null>(null);
  /**
   * 每条会话最近一条用户消息的 id。
   *
   * 流式失败时错误事件不带 sessionId，也没有"这条是回复哪句话"的信息；
   * 要提供「重新生成」只能靠发送时收到的 message.created 记下这一笔。
   */
  const lastUserMessageRef = useRef<Map<string, string>>(new Map());
  // 错误条的动作与错误一起存：state.error 被别的原因改写时，旧动作不能还挂在上面
  const [retryPlan, setRetryPlan] = useState<RetryPlan | null>(null);
  const [retrying, setRetrying] = useState(false);
  /**
   * 输入框里还没发出去的字，按会话分开存。
   *
   * 只留一份 App 级 draft 会让 A 里的半句话跟着用户切到 B，一按回车就发给了 B。
   * ref 同步一份是因为 loadSession 是异步回调，从闭包读 draft 会读到切换前的旧值。
   */
  const draftRef = useRef("");
  const draftsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  /**
   * 消息 id 序列。
   *
   * 虚拟窗口按 id 取下标，而 `state.messages` 每个 token 都会换一个数组——直接传数组会让
   * 高度数组跟着每帧重建。这里只在 id 序列真的变了（新消息/前插/切会话）时才换引用。
   */
  const messageIds = useMemo(() => state.messages.map((m) => m.id), [state.messages]);
  /**
   * 消息列虚拟滚动。
   *
   * 长对话只渲染视口附近那几十行：2000 条的会话里 DOM 里的 `.msg` 稳定在 20 上下，
   * 滚动与流式追加都不再触发整列重排。行高按消息 id 记忆（id 全局唯一，切会话不必清表），
   * 未测量过的行按 `DEFAULT_ROW_HEIGHT` 估。
   */
  const virtual = useVirtualList({
    ids: messageIds,
    scrollRef,
    stickToBottomRef,
  });
  // 拆成两个稳定回调：它们是 useCallback 出来的，可以安全进 effect 依赖。
  // 不把整个 virtual 放进依赖——它的 range 每次滚动都换新对象，effect 会被拖着每帧重跑
  const scrollTo = virtual.scrollTo;
  const scrollToEnd = virtual.scrollToEnd;
  const scrollToAnchor = virtual.scrollToAnchor;
  const captureAnchor = virtual.captureAnchor;

  /** 切换会话前把当前草稿记到它所属的会话名下。没有会话（正在新建）时不记 */
  const rememberDraft = useCallback(() => {
    const sid = activeSessionRef.current;
    if (sid !== null) draftsRef.current.set(sid, draftRef.current);
  }, []);

  /** 切走前把当前 scrollTop 与是否贴底记到会话名下；切回时 loadSession 用它恢复 */
  const rememberScroll = useCallback((sid: string) => {
    const el = scrollRef.current;
    if (el === null) return;
    scrollMemoryRef.current.set(sid, {
      scrollTop: el.scrollTop,
      atBottom: stickToBottomRef.current,
    });
  }, []);

  // 左栏、顶栏、对话面板都读这一条：派生值，不另存一份 state，否则要多处手工同步
  const currentAgent = agents.find((a) => a.id === currentAgentId) ?? null;
  /**
   * 空态里那句"我是谁、能干什么"。
   *
   * 有人格就用它的第一行前 60 字（人格可能是一整段，这里要的是自我介绍不是正文）；
   * 没有人格时给一句通用说明；连 Bot 都没有就是 null，让空态只剩标题。
   */
  const emptyStateHint: string | null =
    currentAgent === null
      ? null
      : currentAgent.persona.trim() === ""
        ? "通用助手：能读写文件、执行命令，动你电脑上的东西前会先问你。"
        : briefError(currentAgent.persona.trim().split("\n")[0] ?? "", 60);

  const visibleAgents = useMemo(() => {
    const query = botQuery.trim().toLowerCase();
    if (query === "") return agents;
    return agents.filter(
      (agent) => agent.name.toLowerCase().includes(query) || agent.emoji.includes(query),
    );
  }, [agents, botQuery]);
  /**
   * 窗口标题跟着当前 Bot 变：`<Bot 名> · HiBot`（ADR-0012）。
   *
   * 多窗口之后这是任务栏与 Alt+Tab 里唯一能分清两扇窗口的线索——用户可能在 A 里
   * 跟小周聊后端、在 B 里跟 HiBot 聊别的。只改本窗口的 document.title 就够：
   * 渲染器状态本来就是每扇窗口一份，A 切 Bot 改不到 B 的标题，不需要任何主进程配合。
   */
  const currentBotName = currentAgent?.name ?? null;
  useEffect(() => {
    document.title = currentBotName === null ? "HiBot" : `${currentBotName} · HiBot`;
  }, [currentBotName]);
  // 群聊里每条消息的作者不同，按 id 查一次比每条消息线性扫一遍列表省事
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  // 正在输入的 Bot 名字：查不到（刚被归档/删掉）时给个人话，别把裸 id 摆给用户看
  const typingNames = state.typingAgentIds.map((id) => agentById.get(id)?.name ?? "某位同事");

  /**
   * 可以 @ 的人：群聊里就是参与者；单聊没有可点的人，联想不出现。
   *
   * 只给参与者，不给"全队"——@ 一个不在群里的人，宿主按名单匹配不到，
   * 结果是"点了名字却没人回"，比不给联想更让人困惑。
   */
  const mentionTargets = useMemo((): MentionTarget[] => {
    if (currentSession === null || currentSession.participants.length < 2) return [];
    return currentSession.participants.flatMap((id) => {
      const agent = agentById.get(id);
      return agent === undefined
        ? []
        : [{ id: agent.id, name: agent.name, emoji: agent.emoji, role: agent.persona.trim().split(/\r?\n/)[0] || null, avatar: agent.avatar }];
    });
  }, [currentSession, agentById]);

  const isGroupSession = currentSession !== null && currentSession.participants.length >= 2;
  // 光标前那一段 @xxx；单聊没有群成员，不进入 @ 联想。mentionHidden 由 Esc 置位
  const mentionRange = mentionHidden || !isGroupSession ? null : mentionQueryAt(draft, caret);
  const mentionMatches = useMemo(
    () => (mentionRange === null ? [] : matchMentionTargets(mentionTargets, mentionRange.query)),
    [mentionRange, mentionTargets],
  );
  const mentionOpen = isGroupSession && mentionRange !== null;
  // 列表变短时（继续打字）索引要收回来，否则回车选中一个不存在的项
  const activeMention = mentionMatches[Math.min(mentionIndex, mentionMatches.length - 1)] ?? null;
  const skillRange = skillPickerHidden ? null : skillInvocationQueryAt(draft, caret);
  const skillMatches = useMemo(
    () => skillRange === null ? [] : matchSkillTargets(enabledSkills, skillRange.query),
    [enabledSkills, skillRange],
  );
  const skillPickerOpen = !mentionOpen && skillMatches.length > 0;
  const activeSkill = skillMatches[Math.min(skillIndex, skillMatches.length - 1)] ?? null;

  useEffect(() => {
    let active = true;
    if (currentAgentId === null) {
      setEnabledSkills([]);
      return () => { active = false; };
    }
    void client.listSkills(currentAgentId).then((skills) => {
      if (active) setEnabledSkills(skills.filter((skill) => skill.enabled === true && skill.valid));
    }).catch(() => {
      if (active) setEnabledSkills([]);
    });
    return () => { active = false; };
  }, [client, currentAgentId, settingsSection]);

  const pickSkill = useCallback((skill: Pick<SkillSummary, "id" | "name" | "description">) => {
    if (skillRange === null) return;
    const next = applySkillInvocation(draft, skillRange, skill.id);
    setDraft(next.text);
    setCaret(next.caret);
    setSkillIndex(0);
    setSkillPickerHidden(true);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }, [draft, skillRange]);

  /**
   * 选中一个候选人：补进草稿、把光标放到名字后面。
   *
   * 光标要显式写回去——受控 textarea 重渲染后浏览器会把光标挪到末尾，
   * 用户接着打的字就跑到了整句话最后面。用 requestAnimationFrame 等这一帧的值写进 DOM 再设。
   */
  const pickMention = useCallback(
    (target: MentionTarget) => {
      if (mentionRange === null) return;
      const next = applyMention(draft, mentionRange, target.name);
      setDraft(next.text);
      setCaret(next.caret);
      setMentionIndex(0);
      setMentionHidden(true);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      });
    },
    [draft, mentionRange],
  );

  /**
   * 载入一个已经存在的会话：切 ref、拉历史与审批、dispatch reset。
   *
   * seq 由调用方占用后传进来，不在这里自增：selectAgent 要先建会话才有的可载入，
   * 而建会话要走一次网络。递增放在这里的话，那段窗口里用户点的下一个 Bot
   * 会被这次迟到的载入挤掉——最后写进界面的反而是先点的那一个。
   */
  const loadSession = useCallback(
    async (agent: AgentSummary, sid: string, seq: number, session: SessionSummary | null) => {
      if (seq !== loadSeqRef.current) return;
      // 切过去之前先把旧会话的草稿收好：A 的半句话不该出现在 B 的输入框里
      const previousSid = activeSessionRef.current;
      if (previousSid !== null && previousSid !== sid) {
        draftsRef.current.set(previousSid, draftRef.current);
        // 切走前记住滚动位置：用户翻到一半去看了眼别的对话，回来该停在原处
        rememberScroll(previousSid);
      }
      setLoadingSession(true);
      // 换了一个会话：上一次的"没读到"不能挂在新的这段对话上
      setSessionLoadError(null);
      setHasMore(false);
      setOldestSeq(null);
      setLoadingOlder(false);
      loadingOlderRef.current = false;
      setShowJumpToLatest(false);
      setCurrentAgentId(agent.id);
      const savedDraft = draftsRef.current.get(sid) ?? "";
      setDraft(savedDraft);
      draftRef.current = savedDraft;
      setCaret(savedDraft.length);
      setMentionHidden(false);
      setSkillPickerHidden(false);
      setSkillIndex(0);
      setMentionIndex(0);
      // null 表示只拿到了 id（按 agent.sessionId 恢复），标题先兜底，开关一次面板就校正
      setCurrentSession(session);
      // 本地那条 Bot 的"当前会话"跟着走：不跟着走的话，点回左栏同一个 Bot 会跳回上一个会话，
      // 用户刚做的切换等于没发生（宿主那份只在建会话时更新，指望不上）
      setAgents((list) => list.map((a) => (a.id === agent.id ? { ...a, sessionId: sid } : a)));
      activeSessionRef.current = sid;
      setSessionId(sid);
      // 先清空再拉：拉取要几百毫秒，这期间界面不能还挂着上一个会话的内容。
      // 更糟的是拉取失败时旧内容会一直留着，而事件和发送已经指向新会话——
      // 用户看到"顶栏是新 Bot、正文是旧 Bot"，会以为数据串了。
      dispatch({ type: "reset", messages: [], approvals: [] });
      try {
        const [page, approvals, summary] = await Promise.all([
          // 首屏只拉最近一页：1000 条的老会话也不必等全量历史才能显示
          client.listMessages(sid, { limit: MESSAGE_PAGE_SIZE }),
          // 应用重启后审批记录还在库里，切回来要让用户看到"还等你点头"
          client.listApprovals(sid).catch((): ApprovalView[] => []),
          // 只有 id 的恢复路径（重启、搜到别的会话）：标题与群成员都得补一次，
          // 否则顶栏显示"新对话"、群聊徽标不亮——数据在库里，界面却说没有
          session === null ? client.getSession(sid).catch((): SessionSummary | null => null) : Promise.resolve(session),
        ]);
        if (seq !== loadSeqRef.current) return;
        if (summary !== null) setCurrentSession(summary);
        const savedScroll = scrollMemoryRef.current.get(sid);
        stickToBottomRef.current = savedScroll?.atBottom ?? true;
        // 先挂好滚动修正再 dispatch：useLayoutEffect 在提交后同一帧执行，晚设置会错过这一帧
        pendingScrollRef.current =
          savedScroll === undefined
            ? { kind: "bottom" }
            : { kind: "restore", scrollTop: savedScroll.scrollTop, atBottom: savedScroll.atBottom };
        setHasMore(page.hasMore);
        setOldestSeq(page.oldestSeq);
        dispatch({ type: "reset", messages: page.messages, approvals });
        // 切回一个还在流式的会话：重拉的历史里没有"还在写"这回事，光标得从 ref 补回来，
        // 否则用户看到一条停在半截的消息，分不清是断了还是正在生成
        const streamingId = streamingRef.current.get(sid);
        if (
          sendingForRef.current === sid &&
          streamingId !== undefined &&
          page.messages.some((m) => m.id === streamingId)
        ) {
          dispatch({ type: "streaming", messageId: streamingId });
        }
      } catch (error) {
        /*
         * 历史没读到：交给正文的错误态（带重试），不再往错误条里塞一份。
         *
         * 两处同时说同一件事时，用户看到的是"提示 + 空白正文"，还是不知道该怎么办；
         * 而这里多一个 setSessionLoadError 之后，正文那块地方就能自己给下一步。
         */
        if (seq === loadSeqRef.current) setSessionLoadError(errorText(error));
      } finally {
        // 被更新的一次载入作废时不要清：新的那次会自己清，提前清会让输入框在旧对话上解锁
        if (seq === loadSeqRef.current) setLoadingSession(false);
      }
    },
    [client, rememberScroll],
  );

  /**
   * 重读当前这段对话的历史。
   *
   * 正文错误态上那个「重试」：重新走一次完整的载入（seq 也要新占一个，
   * 否则迟到的旧响应会把它当成已作废的那一次）。
   */
  const retryLoadSession = useCallback((): void => {
    if (currentAgent === null || sessionId === null) return;
    const seq = (loadSeqRef.current += 1);
    void loadSession(currentAgent, sessionId, seq, currentSession);
  }, [currentAgent, currentSession, loadSession, sessionId]);

  /**
   * 选中一个 Bot：有会话就直接载入，没有就现场建一个。
   * 会话在"选中时"建而不是启动时批量建——新建的 Bot 用户可能永远不聊，省一堆空会话。
   */
  const selectAgent = useCallback(
    async (agent: AgentSummary) => {
      const seq = (loadSeqRef.current += 1);
      // 先记下当前会话的草稿，再决定切去哪
      rememberDraft();
      setCurrentAgentId(agent.id);
      if (agent.sessionId === null) {
        // 建会话要等一次网络往返：这段窗口里不能让回车把消息发到上一个 Bot。
        // 正文也必须一起清：顶栏已经是新 Bot，消息区还挂着上一个 Bot 的话就是串台。
        // 但切走前的滚动位置要留住：用户可能还要切回刚才那个对话
        if (activeSessionRef.current !== null) rememberScroll(activeSessionRef.current);
        activeSessionRef.current = null;
        setSessionId(null);
        setCurrentSession(null);
        setDraft("");
        draftRef.current = "";
        dispatch({ type: "reset", messages: [], approvals: [] });
      }
      if (agent.sessionId !== null) {
        await loadSession(agent, agent.sessionId, seq, null);
        return;
      }
      try {
        const created = await client.createSession(agent.id, "新对话");
        // 先记下刚建的会话再载入：这次载入可能已经被下一次点击作废，
        // 但会话确实建出来了，不记的话下次点回这个 Bot 会再建一个空会话。
        // 活跃时间也一起记上：宿主那份只在建会话时更新，刚聊完却写"还没聊过"是假话
        setAgents((list) =>
          list.map((a) =>
            a.id === agent.id ? { ...a, sessionId: created.id, lastActiveAt: Date.now() } : a,
          ),
        );
        await loadSession(agent, created.id, seq, created);
      } catch (error) {
        if (seq === loadSeqRef.current) dispatch({ type: "error", message: errorText(error) });
      }
    },
    [client, loadSession, rememberDraft, rememberScroll],
  );

  /**
   * 重拉归档列表。归档/恢复之后都调它，别让左栏的数字和面板里的列表各说各话。
   *
   * 失败时不清空：留着上一次的真实列表（面板的错误态会连同这份旧结果一起显示），
   * 并把原因记下来交给面板——把空数组画成「还没有归档的 Bot」是在说假话。
   * 返回 Promise：面板的重试按钮要等这一次往返真的走完再解锁。
   */
  const refreshArchived = useCallback(async (): Promise<void> => {
    try {
      setArchived(await client.listArchivedAgents());
      setArchivedError(null);
      setArchivedLoaded(true);
    } catch (error) {
      setArchivedError(errorText(error));
    }
  }, [client]);

  /**
   * 拉 Bot 列表并载入第一个。
   *
   * 抽成可重入的 callback 而不是写在 effect 里：左栏的「重试」按钮要能再调一次。
   * 失败时**保留**上一次的列表（第一次就是空），并单独记 agentsError——
   * 把"没拉到"画成"没有 Bot"就是债务表那条假空态。
   */
  const loadAgents = useCallback(
    async (preferId: string | null): Promise<void> => {
      setAgentsLoading(true);
      setAgentsError(null);
      try {
        const list = await client.listAgents();
        setAgents(list);
        setConn("online");
        // 归档列表顺手拉一次：左栏那个「已归档（N）」的数字不能等用户点开才准。
        // 不 await：它是个次要数字，不该拖住首屏；失败的路径交给 refreshArchived 自己记
        void refreshArchived();
        // 已经选中过就不抢：用户可能正在看某个 Bot，重试只是把列表补回来
        const first = list.find((a) => a.id === preferId) ?? list[0];
        if (first !== undefined) await selectAgent(first);
      } catch (error) {
        setAgentsError(errorText(error));
      } finally {
        setAgentsLoading(false);
      }
    },
    [client, refreshArchived, selectAgent],
  );

  /**
   * 拉"模型配没配"。
   *
   * 与 Bot 列表分开：一个是核心数据，一个是首屏引导要用的判断；
   * 后者失败只当未知（不弹向导、也不报错），不该让一个次要请求把左栏打成错误态。
   */
  const loadModelSettings = useCallback(async (): Promise<void> => {
    try {
      const settings = await client.getModelSettings();
      setModelReady(settings.configured);
      setModelInjected(settings.injected === true);
    } catch {
      setModelReady(null);
    }
  }, [client]);

  // 1) 健康探测 + 拉 Bot 列表 + 拉模型配置。失败的路径由 loadAgents 自己记
  useEffect(() => {
    void (async () => {
      try {
        await client.health();
      } catch (error) {
        setConn("offline");
        setAgentsLoading(false);
        setAgentsError(errorText(error));
        dispatch({ type: "error", message: errorText(error) });
        return;
      }
      await loadAgents(null);
      await loadModelSettings();
    })();
  }, [client, loadAgents, loadModelSettings]);

  /**
   * 向导该不该弹：每次模型状态 / Bot 列表 / 进度变了都重算。
   *
   * 放在 effect 里而不是渲染期算：它要读 localStorage 的进度并可能回写
   * （normalizeResume 会把"停在第三步但 Bot 已没了"退回第二步）。
   */
  useEffect(() => {
    if (modelReady === null) return;
    const normalized = normalizeResume(
      onboarding,
      onboarding.botId === null ? false : agents.some((a) => a.id === onboarding.botId),
    );
    if (normalized !== onboarding) setOnboarding(normalized);
    const show = shouldShowOnboarding({
      draft: normalized,
      modelReady,
      hasBot: agents.length > 0,
      injectedModel: modelInjected,
    });
    // 只自动打开，不自动关闭：用户在向导里点「跳过」由 skipOnboarding 关
    if (show && !normalized.finished && !normalized.skipped) setOnboardingOpen(true);
  }, [agents, modelInjected, modelReady, onboarding]);

  /** 向导进度变了就落盘。密钥不在 draft 里，白名单写入见 onboarding-state.ts */
  useEffect(() => {
    writeOnboarding(window.localStorage, onboarding);
  }, [onboarding]);

  /**
   * 向导里配好的 Bot：换掉左栏里那一条；列表里没有就补上。
   *
   * 换而不是追加——向导配的是宿主自带的默认 Bot（见 OnboardingWizard 的 bot 注释），
   * 再追加一次会让左栏出现两只同 id 的条目。
   * 但要容忍"列表里还没有它"：启动时 listAgents 失败过的话这里是空数组，而向导
   * 第二步是自己重新读到名单才配好的。只换不补，等于把用户刚配好的同事藏起来——
   * 第三步的 onSent 也就找不到那只 Bot，示例句发出去了却在界面上无处可看。
   */
  const replaceOnboardingBot = useCallback((agent: AgentSummary) => {
    setAgents((list) =>
      list.some((a) => a.id === agent.id)
        ? list.map((a) => (a.id === agent.id ? agent : a))
        : [...list, agent],
    );
  }, []);

  /** 走完向导：标记完成并进主界面 */
  const finishOnboarding = useCallback(() => {
    // 参数名避开 App 顶层的 draft（聊天输入框）：同名会让这个回调看起来在改输入框
    setOnboarding((progress) => ({ ...progress, finished: true, skipped: false }));
    setOnboardingOpen(false);
  }, []);

  /**
   * 第三步的示例句发出去了：切到那个会话再收起向导。
   *
   * 不切的话主界面停在第二步选中 Bot 时建的那个空会话上——用户点完示例句
   * 看到的是一片空白，而消息其实已经发成功、回复正在另一个会话里流式输出。
   * 这是"操作成功了但界面说没成功"，比报错更让人困惑。
   */
  const finishOnboardingWithSession = useCallback(
    (agentId: string, session: SessionSummary) => {
      const target = agents.find((a) => a.id === agentId) ?? null;
      if (target === null) {
        // 列表里没有（极端情况：向导期间 Bot 被别处归档了）：只收向导，不硬切到一个不存在的会话
        finishOnboarding();
        return;
      }
      // 先把"这个 Bot 的当前会话"改成刚建的那个，再载入：左栏的活跃时间与顶栏标题都读这份
      setAgents((list) =>
        list.map((a) => (a.id === agentId ? { ...a, sessionId: session.id, lastActiveAt: Date.now() } : a)),
      );
      const seq = (loadSeqRef.current += 1);
      // 不 await：收起向导不该等历史拉回来，SSE 已经在推这条回复了
      void loadSession(target, session.id, seq, session);
      finishOnboarding();
    },
    [agents, finishOnboarding, loadSession],
  );

  /**
   * 跳过向导。
   *
   * 明确记 skipped 而不是 finished：两者在界面上是一回事（都进主界面），
   * 但语义不同——"跳过"意味着模型很可能没配好，首屏仍要如实提示"先接上模型"。
   * 装作配好了才是真正的误导。
   */
  const skipOnboarding = useCallback(() => {
    setOnboarding((progress) => ({ ...progress, skipped: true }));
    setOnboardingOpen(false);
  }, []);

  /**
   * 归档一个 Bot。
   *
   * 归档的就是当前这个时，必须换到列表里第一个：停在一个已经不在列表里的 Bot 上最糟——
   * 用户接着打字，请求会打到一个列表里找不到的会话。一个都不剩就退回空态。
   */
  const archiveBot = useCallback(
    async (agent: AgentSummary) => {
      setArchiving(true);
      try {
        await client.archiveAgent(agent.id);
      } catch (error) {
        setArchiveError(errorText(error));
        setArchiving(false);
        return;
      }
      setArchiving(false);
      setArchiveTarget(null);
      setArchiveError(null);

      const remaining = agents.filter((a) => a.id !== agent.id);
      setAgents(remaining);
      void refreshArchived();

      if (agent.id !== currentAgentId) return;
      const next = remaining[0];
      if (next) {
        await selectAgent(next);
        return;
      }
      setCurrentAgentId(null);
      setSessionId(null);
      // 会话对象也要跟着清：否则顶栏那个「对话」按钮还写着刚归档掉那个 Bot 的标题
      setCurrentSession(null);
      activeSessionRef.current = null;
      dispatch({ type: "reset", messages: [] });
    },
    [agents, client, currentAgentId, refreshArchived, selectAgent],
  );

  /** 恢复归档的 Bot：只把它放回左栏，不抢当前会话——用户是想找回它，不一定马上聊 */
  const restoreBot = useCallback(
    async (agentId: string): Promise<string | null> => {
      try {
        const restored = await client.restoreAgent(agentId);
        setArchived((list) => list.filter((a) => a.id !== agentId));
        setAgents((list) => [...list, restored]);
        return null;
      } catch (error) {
        return errorText(error);
      }
    },
    [client],
  );

  const cancelArchive = useCallback(() => {
    setArchiveTarget(null);
    setArchiveError(null);
  }, []);

  const confirmArchive = useCallback(() => {
    if (archiveTarget) void archiveBot(archiveTarget);
  }, [archiveBot, archiveTarget]);

  const closeArchived = useCallback(() => setArchivedOpen(false), []);

  /**
   * 刷新「需要你」的两个列表。
   *
   * 不做定时轮询：审批只会在两种时刻变化——SSE 推来 approval.* 事件，或者用户自己动的手。
   * 定时拉只会在用户什么都没干的时候，每 5 秒打一次 API。
   */
  const refreshApprovals = useCallback(async (): Promise<void> => {
    /*
     * 失败与"确实为空"必须分开：网络抖一下就把徽标清零，会让用户以为没人等他。
     * 所以两件事分别记：拉到就换列表，拉不到就保留旧列表 + 记下原因（面板据此显示错误态）。
     */
    const [pendingResult, grantsResult] = await Promise.all([
      client
        .listPendingApprovals()
        .then((rows) => ({ rows, error: null as string | null }))
        .catch((error: unknown) => ({ rows: null, error: errorText(error) })),
      client
        .listGrants()
        .then((rows) => ({ rows, error: null as string | null }))
        .catch((error: unknown) => ({ rows: null, error: errorText(error) })),
    ]);
    if (pendingResult.rows !== null) {
      setPending(pendingResult.rows);
      setApprovalsError(null);
      setApprovalsLoaded(true);
    } else {
      setApprovalsError(pendingResult.error);
    }
    // 授权列表是次要信息（面板下半段），失败不动旧列表、也不拿它当面板的错误态；
    // 但要把失败记下来：面板据此只写「已记住的授权」，不写数字、不写"还没有"
    if (grantsResult.rows !== null) {
      setGrants(grantsResult.rows);
      setGrantsError(null);
      setGrantsLoaded(true);
    } else {
      setGrantsError(grantsResult.error);
    }
  }, [client]);

  // 启动时先拉一次：应用重启后审批记录还在库里，徽标不能等到下一条事件才亮
  useEffect(() => {
    void refreshApprovals();
  }, [refreshApprovals]);

  /**
   * 有没有任何浮层开着。
   *
   * 全局快捷键要用"最新值"判断，但监听只挂一次（否则每开一个面板都要重挂 document 监听）。
   * 放 ref 而不是进依赖：它是判断条件，不是渲染输入。
   */
  /**
   * 用户改过的键。
   *
   * 注册表是键位的唯一真相：这个组件里每一条键（含原先写死的 Ctrl+/、Ctrl+Home/End）
   * 都从 resolveShortcuts 取，所以改完键立刻生效，不需要重挂任何东西。
   */
  const overrides = useSyncExternalStore(subscribeOverrides, getOverrides, getOverrides);

  const overlayOpenRef = useRef(false);
  overlayOpenRef.current =
    paletteOpen ||
    keymapOpen ||
    sessionsOpen ||
    settingsSection !== null ||
    tasksOpen ||
    approvalsOpen ||
    archivedOpen ||
    groupOpen ||
    botFormTarget !== null ||
    archiveTarget !== null;

  /**
   * 窗口拉宽过 900px 就把抽屉收掉。
   *
   * 不收的话，抽屉状态会一直留着：宽窗下遮罩被 CSS 隐藏（看不见也点不到），
   * 但用户再缩窄窗口时抽屉会自己又弹出来——他刚才明明没点开过。
   */
  useEffect(() => {
    const wide = window.matchMedia("(min-width: 900px)");
    const onChange = (): void => {
      if (wide.matches) setSidebarOpen(false);
    };
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, []);

  /**
   * 窄窗抽屉的焦点与 Esc。
   *
   * 不用 useDialogFocus：那个 hook 是给模态弹层写的（焦点陷阱 + 关闭时还焦点），
   * 而抽屉不是模态——遮罩后面就是对话区，把 Tab 关在 264px 里反而挡了"看一眼就去打字"。
   * 这里只做两件必须做的事：打开时把焦点移进抽屉（否则焦点还留在抽屉外面，读屏用户不知道它开了），
   * 关闭时还给那颗开关（抽屉此刻 visibility: hidden，焦点留在里面等于焦点凭空消失）。
   */
  useEffect(() => {
    if (!sidebarOpen) return;
    sidebarRef.current?.focus();
    function onKey(event: KeyboardEvent): void {
      // 输入法组词时的 Esc 是"取消候选"
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      /*
       * Esc 分层，沿用主界面现有的那套判断，不另造一套：
       * 1. 输入框里有草稿/@ 联想时，composer 已经 preventDefault 吃掉这一次——草稿优先；
       * 2. 浮层开着时归浮层（useDialogFocus），压在下面的抽屉不该跟着关。
       * 所以监听挂在冒泡阶段：上面两层先过手，它们认领了这里就什么都不做。
       * 挂捕获阶段会抢在 composer 之前，按 Esc 会连抽屉带草稿一起收掉。
       */
      if (event.defaultPrevented || overlayOpenRef.current) return;
      setSidebarOpen(false);
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      sidebarToggleRef.current?.focus();
    };
  }, [sidebarOpen]);

  /** 偏好变了：落到 <html data-motion>（CSS 靠它关动画）并持久化 */
  useEffect(() => {
    applyMotionPreference(document, motion);
    writeMotionPreference(window.localStorage, motion);
  }, [motion]);

  /** 字号档位变了：改写 <html> 上的 --text-* 内联值（见 applyFontStep） */
  useEffect(() => {
    applyFontStep(fontStep);
  }, [fontStep]);

  /**
   * 打开一个懒加载面板。
   *
   * 两件事都要做：
   * 1. `show()` 立刻把面板挂上——绝不能等 chunk 到货再挂。试过那个顺序，
   *    "点击→面板可见"会从一帧拉长到一次文件读取（实测 69ms → 2.1s），
   *    任何依赖那个窗口的逻辑都会跟着漂。
   * 2. 预取 chunk。它与 React.lazy 内部那次 import 是同一个模块请求，浏览器只取一次；
   *    提前发是为了不等 React 的渲染调度。
   *
   * 用户"点了没反应"的担心由面板自己的 Suspense 占位解决：同尺寸遮罩 + 「打开中…」
   * 在同一帧出现。不在按钮上换文案——面板一挂上按钮就被遮罩盖住了，换了也看不见。
   *
   * 预取失败不拦着面板打开：停在一个永远点不动的按钮上，用户没有任何线索，
   * 而 React 至少会把加载错误报出来。
   */
  const openPanel = useCallback((key: PanelKey, show: () => void) => {
    show();
    /**
     * 记下到货的组件，挂载点就换成真组件。
     *
     * 关键是**这一次渲染的时机**：它在 chunk 求值完的那个微任务里排队，
     * 紧接着就渲染并提交，不经过 React 对懒加载的那一轮重试。那一轮重试
     * 要等下一次任务调度——空载 30-40ms，六个 Electron 并行时是 305-310ms
     * （复现数据见 lazy-panels.ts 顶部）。
     *
     * 不用 flushSync：它会把被动 effect 和布局一起同步跑掉，首次挂载反而慢
     * （实测 flushSync 里 38ms 同步执行）。
     */
    void PANEL_PRELOAD[key]()
      .then((component) => {
        setPanels((prev) => (prev[key] === null ? withPanel(prev, key, component) : prev));
      })
      .catch(() => undefined);
  }, []);

  /** 打开「对话」面板并定位到搜索框（Ctrl+K 与顶栏按钮共用一条路径） */
  const openSessions = useCallback(
    (focusSearch: boolean) => {
      openPanel("sessions", () => {
        setSessionsFocusSearch(focusSearch);
        setSessionsOpen(true);
      });
    },
    [openPanel],
  );

  // ---------- 注册表里"开面板"之外的那些命令 ----------
  // 这十来条 <CommandPaletteHost> 不认识（它只管开放哪个面板），所以动作在 App 里；
  // 键仍然只从注册表来，见下面那个 effect。

  /** 停一条任务：任务面板里那颗「停止」与 Ctrl+. 走同一条路，按钮状态也就不会两套 */
  const stopOneTask = useCallback((taskId: string): void => {
    setStoppingTasks((prev) => new Set(prev).add(taskId));
    void client.stopTask(taskId).catch(() => {
      // 停止失败（任务刚好自己结束了也算）：交给下一轮列表把状态纠正过来
      setStoppingTasks((prev) => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    });
  }, [client]);

  /**
   * 停止正在跑的任务（Ctrl+.）。
   *
   * 恰好一条在跑就停它；0 条或多条就打开任务中心——多条同时跑时猜"想停哪一条"一定会猜错，
   * 猜错的代价是掐掉别的活儿。把选择权交回去比猜错好。
   */
  const stopRunningTask = useCallback((): void => {
    const running = tasks.filter((task) => task.status === "running");
    const only = running.length === 1 ? running[0] : undefined;
    if (only === undefined) {
      openPanel("tasks", () => setTasksOpen(true));
      return;
    }
    stopOneTask(only.id);
  }, [openPanel, stopOneTask, tasks]);

  /**
   * 上一个 / 下一个对话（Ctrl+Tab / Ctrl+Shift+Tab）。
   *
   * 列表每次都现拉：左栏那份 agents 里没有会话清单，而"最近的对话"本来就该以宿主为准。
   * 一次网络往返对单次切换是可接受的（会话面板打开时也是这么拉的）。
   */
  const stepSession = useCallback(
    async (delta: 1 | -1): Promise<void> => {
      if (currentAgent === null) return;
      try {
        const list = await client.listSessions(currentAgent.id);
        if (list.length < 2) return;
        const index = list.findIndex((session) => session.id === activeSessionRef.current);
        // 当前会话不在列表里（刚建好还没拉到时）：往后就从头开始，往前就从末尾开始
        const nextIndex =
          index < 0 ? (delta === 1 ? 0 : list.length - 1) : (index + delta + list.length) % list.length;
        const target = list[nextIndex];
        if (target === undefined || target.id === activeSessionRef.current) return;
        const seq = (loadSeqRef.current += 1);
        await loadSession(currentAgent, target.id, seq, target);
      } catch (error) {
        dispatch({ type: "error", message: errorText(error) });
      }
    },
    [client, currentAgent, loadSession],
  );

  /**
   * 复制最后一条 Bot 回复（Ctrl+Shift+C）。
   *
   * 没有回复时什么都不做：没有可复制的东西，弹一条红字只会让人以为坏了。
   * 复制失败必须说出来——剪贴板被系统拒绝时静默"成功"是最误导人的一种。
   */
  const copyLastReply = useCallback(async (): Promise<void> => {
    const last = state.messages
      .toReversed()
      .find((message) => message.role === "assistant" && messageText(message).trim() !== "");
    if (last === undefined) return;
    if (!(await copyText(messageText(last)))) {
      dispatch({ type: "error", message: "没能复制到剪贴板：系统拒绝了这次写入。" });
    }
  }, [state.messages]);

  /** 把当前对话导出成 Markdown：与「对话」面板每行那颗「导出」走同一对接口 */
  const exportCurrentSession = useCallback(async (): Promise<void> => {
    const sid = activeSessionRef.current;
    if (sid === null) return;
    try {
      const content = await client.exportSession(sid);
      // saved=false 是用户在系统保存框里点了取消，不是错误：不提示、也不报红
      await window.hibot.saveTextFile({ defaultName: exportFileName(sessionTitle(currentSession)), content });
    } catch (error) {
      dispatch({ type: "error", message: errorText(error) });
    }
  }, [client, currentSession]);

  /**
   * 折叠 / 展开左边的 Bot 列表（Ctrl+B）。
   *
   * 收起来的那一刻焦点可能正在列表里（刚点过某个 Bot），display:none 会把焦点甩回 body，
   * 键盘用户的下一次 Tab 就从页面开头重来。所以先看焦点在不在栏里，在就交还给输入框。
   */
  const toggleSidebar = useCallback((): void => {
    const focusInside = sidebarRef.current?.contains(document.activeElement) ?? false;
    setSidebarCollapsed((collapsed) => !collapsed);
    if (focusInside) requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  /** 审批中心（Ctrl+Shift+A）：与 Ctrl+3 同一个面板，两条命令可以分别改键 */
  const openApprovalsPanel = useCallback((): void => {
    void refreshApprovals();
    openPanel("approvals", () => setApprovalsOpen(true));
  }, [openPanel, refreshApprovals]);

  const largerFont = useCallback((): void => {
    setFontStep((step) => Math.min(step + 1, FONT_STEPS.length - 1));
  }, []);
  const smallerFont = useCallback((): void => {
    setFontStep((step) => Math.max(step - 1, 0));
  }, []);
  const resetFont = useCallback((): void => {
    setFontStep(DEFAULT_FONT_STEP);
  }, []);

  /**
   * 命令 id → 动作。每次提交后刷新，键盘监听只挂一次。
   *
   * 为什么不把每个回调塞进那个 effect 的依赖：copyLastReply 依赖 state.messages，
   * 而它每来一个 token 就换一次引用——那样 document 上的监听会每帧重挂一次
   * （命令面板宿主对它那几个动作用的是同一个办法）。
   */
  const keyActionsRef = useRef<Readonly<Record<string, () => void>>>({});
  const newSessionRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    keyActionsRef.current = {
      "open-search": () => openSessions(true),
      "open-sessions": () => openSessions(true),
      "open-tasks": () => openPanel("tasks", () => setTasksOpen(true)),
      "open-approvals": openApprovalsPanel,
      "open-settings-direct": () => openPanel("settings", () => setSettingsSection("providers")),
      "open-settings": () => openPanel("settings", () => setSettingsSection("providers")),
      "toggle-theme": toggleTheme,
      "new-session": () => newSessionRef.current(),
      "toggle-sidebar": toggleSidebar,
      "font-larger": largerFont,
      "font-smaller": smallerFont,
      "font-reset": resetFont,
      "next-session": () => void stepSession(1),
      "prev-session": () => void stepSession(-1),
      "focus-composer": () => inputRef.current?.focus(),
      "copy-last-reply": () => void copyLastReply(),
      "export-session": () => void exportCurrentSession(),
      "stop-generation": () => void stop(),
      "open-approvals-center": openApprovalsPanel,
      "stop-running-task": stopRunningTask,
      "scroll-to-start": () => scrollTo(0),
      "scroll-to-end": scrollToEnd,
    };
  });

  /**
   * 全局快捷键（注册表里除「命令面板宿主管的那 8 条」以外的全部）。
   *
   * 挂在 document 的捕获阶段：输入框里的 keydown 会冒泡到 window，但有些元素
   * （比如按 Esc 收起 @ 联想）会 stopPropagation。用捕获阶段保证"全局键"不会被
   * 某个局部处理器吃掉——这正是一处漏拦、整个键就没反应的老问题。
   *
   * Esc 分三层，从里到外：草稿 → 浮层 → 什么都不做。弹层自己那套 Esc（useDialogFocus）
   * 监听的是冒泡阶段，所以有浮层时这里不处理 Esc，交给浮层，不会一次关两层。
   *
   * 键一律从注册表取（原先 Ctrl+/ 与 Ctrl+Home/End 是在这里写死 parseShortcut 的）：
   * 写死的那几颗在用户改过键之后会"界面写着新键、按下去还是旧键"，
   * 而那两个固定键也不该与注册表各存一份真相。
   */
  useEffect(() => {
    const platform = platformOf(window.hibot.platform);
    const shortcuts = resolveShortcuts(overrides);

    function onKey(event: KeyboardEvent): void {
      // 输入法组词时的按键属于候选词，不能当快捷键
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const editable = isEditableElement(
        target === null ? null : { tagName: target.tagName, isContentEditable: target.isContentEditable },
      );
      /**
       * 这个键是不是这条命令**现在生效**的那一颗（用户改过就是新键）。
       * editable 可以按命令覆盖：默认跟着焦点走，个别命令要看"忽略输入框"的判据。
       */
      const hit = (commandId: string, ignoreEditable = false): boolean => {
        const shortcut = shortcuts[commandId] ?? null;
        return shortcut !== null && matches(event, shortcut, { platform, editable: ignoreEditable ? false : editable });
      };
      const fire = (commandId: string): void => {
        event.preventDefault();
        keyActionsRef.current[commandId]?.();
      };

      // 速查浮层自己开着时，Ctrl+/ 是关掉它；其余情况只有主界面才响应
      if (hit("open-keymap")) {
        if (!keymapOpen && overlayOpenRef.current) return;
        event.preventDefault();
        setKeymapOpen(!keymapOpen);
        return;
      }
      /**
       * Ctrl+Home / Ctrl+End：滚到这段对话的头 / 尾。
       *
       * 虚拟化之后"屏外的消息根本不在 DOM 里"，浏览器的原生 Home/End 只能到**已渲染**的那几十行，
       * 键盘用户于是没法只靠键盘走完整个会话——鼠标拖滚动条可以，键盘不行。
       * 这两个键把"头"和"尾"映射到列表的首尾（尾用 scrollToEnd，它会把窗口同步挪过去，
       * 不会先画一帧底部空白）。
       *
       * 焦点在输入框里时**不拦**：Ctrl+Home/Ctrl+End 在那儿是"光标到开头/结尾"，
       * 是用户在编辑草稿时真要用的原生行为，抢走等于把正在打的字弄乱。
       */
      if (!editable) {
        if (hit("scroll-to-start")) {
          fire("scroll-to-start");
          return;
        }
        if (hit("scroll-to-end")) {
          fire("scroll-to-end");
          return;
        }
      }
      /**
       * Esc 停生成。这条不看 isEditableElement：停生成恰恰要在焦点躺在输入框里时按。
       *
       * 有草稿时让给 composer——那里 Esc 是「清草稿」，比停生成更靠里，
       * 这条分层是既有约定（e2e/keys.spec.ts「输入框有草稿时 Esc 先清空草稿」钉着它）。
       */
      if (hit("stop-generation", true)) {
        if (sendingFor === null || sendingFor !== sessionId || overlayOpenRef.current || draftRef.current !== "") return;
        fire("stop-generation");
        return;
      }
      /**
       * 其余全局键：浮层开着时一个都不响应（否则会在设置上面再叠一层，一次 Esc 关两层）。
       * Ctrl+K 不在这里：它归 <CommandPaletteHost> 管，两个地方各挂一份 = 一次按键开两层。
       */
      if (overlayOpenRef.current) return;
      for (const commandId of APP_KEY_COMMANDS) {
        // 命令面板已挂载后由它接管主题键，避免一次按键在两层各切换一次。
        if (commandId === "toggle-theme" && paletteRequested) continue;
        if (hit(commandId)) {
          fire(commandId);
          return;
        }
      }
    }

    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [keymapOpen, overrides, paletteRequested, sendingFor, sessionId]);

  /**
   * 命令面板宿主是首屏之外的 chunk，但 Ctrl+K 不能等它加载后才开始监听。
   * 这个轻量捕获器只负责第一次按键：预取并挂载宿主，同时把这次打开意图交给它；
   * 宿主挂上后接管后续开合与其它命令，避免首屏带入命令面板实现。
   */
  useEffect(() => {
    if (paletteRequested) return;
    const platform = platformOf(window.hibot.platform);
    const shortcuts = resolveShortcuts(overrides);
    function onKey(event: KeyboardEvent): void {
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const editable = isEditableElement(
        target === null ? null : { tagName: target.tagName, isContentEditable: target.isContentEditable },
      );
      const shortcut = shortcuts["open-palette"] ?? null;
      if (shortcut === null || !matches(event, shortcut, { platform, editable })) return;
      if (overlayOpenRef.current || document.querySelector(".settings, .onboarding") !== null) return;
      event.preventDefault();
      void preloadCommandPaletteHost();
      setPaletteRequested(true);
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [overrides, paletteRequested]);

  /**
   * 深链（hibot://）落到界面动作。
   *
   * 审批那条已经由 use-approval-notifications 接通（通知点击跟它走同一条路径），
   * 这里只补任务中心与会话。深链是**外部输入**：解析失败什么都不做，
   * 会话取不到就只说一句错误，不抛没人接的 Promise。
   *
   * 会话这条要同时知道"哪个同事"和"哪个话题"：先用 getSession 拿归属，
   * 再直接 loadSession（不能借 switchSession——它闭包里的 currentAgent 还是切之前那个）。
   */
  useEffect(() => {
    return onOpen((target) => {
      if (target.kind === "tasks") {
        openPanel("tasks", () => setTasksOpen(true));
        return;
      }
      if (target.kind !== "session" || target.sessionId === null) return;
      const sid = target.sessionId;
      void client
        .getSession(sid)
        .then((session) => {
          const owner = agents.find((a) => a.id === session.participants[0]) ?? currentAgent;
          if (owner === null) return;
          setCurrentAgentId(owner.id);
          const seq = (loadSeqRef.current += 1);
          void loadSession(owner, sid, seq, session);
        })
        .catch((error: unknown) => dispatch({ type: "error", message: errorText(error) }));
    });
  }, [agents, client, currentAgent, loadSession, openPanel]);

  /** 从通知点进来：聚焦由 hook 负责，这里只管把「需要你」打开并拉最新待办 */
  const openApprovalsFromNotification = useCallback(() => {
    setApprovalsOpen(true);
    void refreshApprovals();
  }, [refreshApprovals]);
  // 窗口不在前台时，新审批弹一次系统通知；同一审批只弹一次（HIB-065）
  useApprovalNotifications(pending, openApprovalsFromNotification);

  // 错误被别处清掉（新回合开始 / 重连恢复）时，旧的重试动作不能还挂在界面上
  useEffect(() => {
    if (state.error === null) setRetryPlan(null);
  }, [state.error]);

  /**
   * 拉一次任务列表。
   *
   * 从轮询 effect 里提出来是为了给面板一个真的重试入口（错误态上那颗按钮）。
   * 失败时保留上一次的列表（面板会连同错误一起显示），并记下原因——
   * 空数组 + 「还没有任务」是在骗人：任务还在库里的。
   */
  const refreshTasks = useCallback(async (): Promise<void> => {
    try {
      const list = await client.listTasks("all");
      setTasks(list);
      setTasksError(null);
      setTasksLoaded(true);
      // 已经不在跑的任务从"停止中"里摘掉：按钮状态跟着真实状态走
      setStoppingTasks((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const task of list) if (task.status !== "running") next.delete(task.id);
        return next.size === prev.size ? prev : next;
      });
    } catch (error) {
      setTasksError(errorText(error));
    }
  }, [client]);

  /**
   * 任务中心轮询。
   *
   * 任务状态没有事件可订阅，只能拉：面板关着 5 秒一次（徽标要能自己亮起来），
   * 开着 2 秒一次（盯着输出时得像个活的）。这里拉的是落库的 /v1/tasks，
   * 所以重启后已完成的历史任务也能出现在面板里；输出仍然只在点开时按 offset 追。
   */
  useEffect(() => {
    void refreshTasks();
    const timer = setInterval(() => void refreshTasks(), tasksOpen ? 2_000 : 5_000);
    return () => clearInterval(timer);
  }, [refreshTasks, tasksOpen]);

  /**
   * 重拉当前会话。
   *
   * 用在两种"本地状态可能落后于宿主"的时刻：断线重连（中间可能有事件丢了），
   * 以及宿主重启（seq 从 1 重新数，事件水位必须跟着归零）。
   * 没有选中会话时也要发一次空 reset：只为了把水位归零，否则之后选 Bot，
   * 新事件会被旧的 lastSeq 全部当成重放丢掉。
   */
  const reloadCurrent = useCallback(async () => {
    const sid = activeSessionRef.current;
    if (sid === null) {
      setHasMore(false);
      setOldestSeq(null);
      dispatch({ type: "reset", messages: [], approvals: [], seqReset: true });
      return;
    }
    try {
      const [page, approvals] = await Promise.all([
        client.listMessages(sid, { limit: MESSAGE_PAGE_SIZE }),
        client.listApprovals(sid).catch((): ApprovalView[] => []),
      ]);
      // 拉取期间用户可能切走了：迟到的旧会话历史不能整屏盖掉新会话
      if (activeSessionRef.current !== sid) return;
      const el = scrollRef.current;
      // 断线重连时用户多半停在原处：恢复原 scrollTop；本来贴底就继续贴底
      pendingScrollRef.current =
        el === null || stickToBottomRef.current
          ? { kind: "bottom" }
          : { kind: "restore", scrollTop: el.scrollTop, atBottom: false };
      setHasMore(page.hasMore);
      setOldestSeq(page.oldestSeq);
      dispatch({ type: "reset", messages: page.messages, approvals, seqReset: true });
    } catch (error) {
      dispatch({ type: "error", message: errorText(error) });
    }
  }, [client]);

  // 2) 事件流：只订阅一次，按当前会话过滤。切换 Bot 时不断流，别的 Bot 的 token 只是不进来
  useEffect(() => {
    const unsubscribe = client.subscribe(
      (event) => {
        // 事件流自己报告"断线期间有缺口"：本地状态已经不可信，直接拉一次库
        if (event.type === "health.warning" && event.code === "EVENT_GAP") {
          void reloadCurrent();
          return;
        }
        // 审批是跨会话的：别的 Bot 里弹的卡也要让顶栏亮起来，所以这条判断要放在最前面
        if (event.type === "approval.requested" || event.type === "approval.resolved") {
          void refreshApprovals();
        }
        // 流式标记也是跨会话的，必须在下面"不是当前会话就丢"之前记：
        // 切走的会话还在产字，等切回来时全靠这份记录恢复光标
        if (event.type === "message.part.delta" || event.type === "tool.call.started") {
          streamingRef.current.set(event.sessionId, event.messageId);
          if (event.sessionId !== activeSessionRef.current) setAgents((list) => [...list]);
        } else if (event.type === "message.completed") {
          streamingRef.current.delete(event.sessionId);
          if (event.sessionId !== activeSessionRef.current) setAgents((list) => [...list]);
        }
        // 用户消息的 id 是「重新生成」的入口：流式失败时错误事件不带它，只能发送时记
        if (event.type === "message.created" && event.message.role === "user") {
          lastUserMessageRef.current.set(event.sessionId, event.message.id);
        }
        // 模型流报错时本回合还没走完（不会走发送的 catch），错误条也需要「重新生成」
        if (event.type === "error") {
          const activeSid = sendingForRef.current;
          const messageId = activeSid === null ? undefined : lastUserMessageRef.current.get(activeSid);
          if (activeSid !== null && messageId !== undefined) {
            setRetryPlan({ error: event.message, action: { kind: "regenerate", messageId } });
          }
        }
        if ("sessionId" in event && event.sessionId !== activeSessionRef.current) return;
        dispatch({ type: "event", event });
      },
      (message) => {
        setConn("offline");
        // 记下这一条是"连接"造成的：重连成功时只该清它，见下面 onOpen
        connErrorRef.current = message;
        dispatch({ type: "error", message });
      },
      (info) => {
        // 连上了（含重连成功）：状态拨回在线
        setConn("online");
        /**
         * 只清"连接已断开"那条红字。
         *
         * 原来这里无条件 clear_error，后果是：任何与连接无关的失败（例如库写不进去、
         * 网关报错）只要恰好赶上一次重连，就会被悄悄擦掉——用户看到输入框里的字被退回来了，
         * 却没有任何说明，而失败信息已经没了。重连只证明"连得上"，不证明"刚才那件事成功了"。
         */
        if (connErrorRef.current !== null) {
          dispatch({ type: "clear_error_if", message: connErrorRef.current });
          connErrorRef.current = null;
        }
        // 每次连上都重拉一次审批：断线期间可能刚好有一条审批出现/消失，
        // 只在"宿主重启"时拉会让恢复后的徽标一直停在旧数字上。
        void refreshApprovals();
        if (info.restarted) {
          // 宿主换了进程，seq 归零：水位不清会被自己丢光新事件
          void reloadCurrent();
        }
      },
    );
    return unsubscribe;
  }, [client, refreshApprovals, reloadCurrent]);

  /**
   * 滚动跟随与位置恢复。
   *
   * 三种"消息数组变了"分开处理：
   * - 加载更早：按渲染前后的 scrollHeight 差补偿，视线停在原来那条上；
   * - 切回会话：恢复上次 scrollTop 与贴底状态；
   * - 普通新消息：只有贴底才跟随，否则显示「回到最新」。
   *
   * 用 useLayoutEffect 而不是 useEffect：要在浏览器绘制前改 scrollTop，否则先看到跳位再被拉回。
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const pendingScroll = pendingScrollRef.current;
    if (pendingScroll !== null) {
      pendingScrollRef.current = null;
      if (pendingScroll.kind === "prepend") {
        /**
         * 新内容插在上面：把"原来视口顶端那条"放回原位。
         *
         * 不用 scrollHeight 差：虚拟化之后 scrollHeight 由"已测高度 + 估算高度"拼出来，
         * 前插的那 50 条还没测过，差值会把它们按 96px 估算——实测偏差能到十几行。
         * 改成锚点：prepend 之前记下 id 与它到视口顶的距离，插完按同一 id 摆回去。
         * 锚点那条恰好也被顶出列表（极端情况）时才退回高度差。
         */
        /**
         * 贴底的人**不走锚点**，直接跟到底。
         *
         * 这条分支以前处理完直接 return，跳过下面的贴底跟随，而锚点又把视线按
         * "原来顶端那条"摆回去——用户明明在请求期间滚回了底部，落地却停在几十条
         * 旧消息中间，且「回到最新」也没亮。
         *
         * 光在锚点之后补一次 scrollToEnd 不够：scrollToAnchor 会留下一个待纠偏的锚点，
         * 下一次提交（新插进来的 50 行被测出真实高度）又把人拽回去，实测卡在距底 232px
         * 再也不动。所以贴底时**根本不设锚点**——这是意图层面的二选一，不是先后顺序。
         */
        if (stickToBottomRef.current) {
          scrollToEnd();
          setShowJumpToLatest(false);
          return;
        }
        const anchor = pendingScroll.anchor;
        if (anchor === null || !scrollToAnchor(anchor)) {
          scrollTo(pendingScroll.prevScrollTop + (el.scrollHeight - pendingScroll.prevHeight));
        }
        if (state.messages.length > 0) setShowJumpToLatest(true);
      } else if (pendingScroll.kind === "restore") {
        scrollTo(pendingScroll.scrollTop);
        stickToBottomRef.current = pendingScroll.atBottom;
        setShowJumpToLatest(!pendingScroll.atBottom && state.messages.length > 0);
      } else {
        scrollToEnd();
        stickToBottomRef.current = true;
        setShowJumpToLatest(false);
      }
      return;
    }
    if (stickToBottomRef.current) {
      scrollToEnd();
      setShowJumpToLatest(false);
    } else if (state.messages.length > 0) {
      setShowJumpToLatest(true);
    }
    /**
     * 审批卡也是"新内容"，但它渲染在 .chat 之外（.approvals，max-height 40vh）。
     *
     * 它插进来时压缩的是 .chat 的高度，state.messages 一个字节都没变，
     * 所以这个 effect 以前根本不会重跑：贴底用户的最后一条回复被挤出可视区，
     * 而且没有任何提示。把 approvals.length 加进依赖，贴底时重新贴一次。
     */
  }, [scrollTo, scrollToAnchor, scrollToEnd, state.messages, state.approvals.length]);

  // 错误条也在滚动区里：它出现时同样要贴底，否则用户看到"什么都没发生"
  useEffect(() => {
    if (state.error === null) return;
    if (stickToBottomRef.current) scrollToEnd();
  }, [state.error, scrollToEnd]);

  /** 滚动时更新贴底状态与每会话位置；高频事件只写 ref，setState 仅在布尔变化时发生 */
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
    stickToBottomRef.current = atBottom;
    setShowJumpToLatest(!atBottom && state.messages.length > 0);
    const sid = activeSessionRef.current;
    if (sid !== null) scrollMemoryRef.current.set(sid, { scrollTop: el.scrollTop, atBottom });
  }, [state.messages.length]);

  /**
   * 回到底部并恢复自动跟随。
   *
   * 走 scrollToEnd 而不是直接写 el.scrollTop：虚拟窗口要同步挪到末尾，
   * 而且那次同步写会被浏览器按旧窗口的总高夹住（见 use-virtual-list 里 pendingEndRef 的说明）。
   * 从顶部点这个按钮，直接写会留几百像素空白且不再收敛。
   */
  const jumpToLatest = useCallback(() => {
    scrollToEnd();
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    const el = scrollRef.current;
    const sid = activeSessionRef.current;
    if (sid !== null && el !== null) scrollMemoryRef.current.set(sid, { scrollTop: el.scrollTop, atBottom: true });
  }, [scrollToEnd]);

  /**
   * 加载更早一页。
   *
   * 游标取 oldestSeq；成功后 prepend 并按高度差补偿滚动，失败把原因留在消息区。
   * 不用 hasMore 之外的状态判断"还有没有"，避免两处真相打架。
   */
  const loadEarlier = useCallback(async () => {
    const sid = activeSessionRef.current;
    if (sid === null || oldestSeq === null || !hasMore || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await client.listMessages(sid, { before: oldestSeq, limit: MESSAGE_PAGE_SIZE });
      // 拉取期间可能已经切走：迟到的上一页不能插进新会话
      if (activeSessionRef.current !== sid) return;
      setHasMore(page.hasMore);
      setOldestSeq(page.oldestSeq);
      if (page.messages.length === 0) {
        // 空页意味着其实到头了；留一个点不动的按钮比隐藏更糟
        setHasMore(false);
        return;
      }
      // 在 dispatch 前一刻量：请求期间可能刚好来了新消息，早量会把它们的增量也算进补偿。
      // 锚点在同一个时刻取，它与高度差用的是同一份现场
      const el = scrollRef.current;
      pendingScrollRef.current = {
        kind: "prepend",
        prevHeight: el?.scrollHeight ?? 0,
        prevScrollTop: el?.scrollTop ?? 0,
        anchor: captureAnchor(),
      };
      dispatch({ type: "prepend", messages: page.messages });
    } catch (error) {
      if (activeSessionRef.current === sid) dispatch({ type: "error", message: errorText(error) });
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [captureAnchor, client, hasMore, oldestSeq]);

  const sending = sessionId !== null && sendingFor === sessionId;
  /**
   * 消息流末尾那几条"还没送出去"的话（《03-交互》§4.4）。
   *
   * 与 state.messages 完全分开：那里每一条都对应库里真有的行，分页游标、虚拟滚动的
   * 行高、翻更早的锚点全按它算。这里只是把队列映射成几行可画的视图，落库之后自然由
   * 真实消息接上（drain 送到一条，这里就少一条）。
   */
  const pendingRows = pendingMessages(outbox.items, {
    sessionId,
    enqueuedAt: outboxAtRef.current,
    // 队列是逐条发的，所以"正在发"的永远是队首
    sendingId: sendingFor === null ? null : (outbox.items[0]?.clientMessageId ?? null),
    failedId: outboxFailedId,
  });
  /**
   * 被放弃的消息里属于当前会话的那些。
   *
   * 与待发气泡同一条规矩：在 A 里丢的话不该出现在 B 的界面上。
   */
  const discardedHere = discarded.filter((entry) => entry.item.sessionId === sessionId);
  /** 失败的那条点一下就去看错误条：重发不在这里做，原因和动作都在那条红字上 */
  const focusErrorBar = (): void => errorBarRef.current?.focus();
  const runningTasks = tasks.filter((task) => task.status === "running").length;
  // 动作与当前这条错误对得上才显示：旧错误的重试按钮挂在新错误上是更糟的误导
  const visibleRetry = retryPlan !== null && retryPlan.error === state.error ? retryPlan : null;
  // 一个 Bot 都不剩（把最后一个归档掉了）：主区域要说清下一步，别继续吊着"跟 HiBot 说点什么"
  /**
   * 一只 Bot 都没有（把最后一个归档掉了）。
   *
   * 必须排除"列表没拉到"：那种情况左栏已经给了错误态与重试入口，
   * 消息区再说"没有可聊的同事"就是在重复那个假空态。
   */
  const noBot = agents.length === 0 && conn === "online" && agentsError === null;

  /**
   * 黄条这一帧该显示什么。null = 不显示。
   *
   * 首屏的 connecting 与"断了又连"的 connecting 是两件事：前者是正常启动，
   * 一上来就摆一条「正在重连…」会让人以为出事了，所以只有断过线之后才算重连。
   * 顺序上 recovered 优先于 connecting：恢复那一瞬间如果连接又开始抖，
   * 用户需要的还是"刚才那条已经发出去了"，而不是再吓他一跳。
   */
  const bannerPhase: OfflinePhase | null = bannerHidden
    ? null
    : conn === "offline"
      ? "offline"
      : recovered !== null
        ? "recovered"
        : conn === "connecting" && everOfflineRef.current
          ? "reconnecting"
          : null;

  /**
   * 贴底，**但只在用户本来就贴着底时**。
   *
   * 以前这里无条件滚到底：用户正往上翻历史时发一句话（或点重试），视线会被
   * 一把拽回最下面——他刚翻到的那段就白翻了。判断交给 stickToBottomRef，
   * 它与 handleScroll 是同一个来源，不会出现"按钮说在上翻、这里却说贴底"。
   */
  const scrollToBottom = useCallback(() => {
    if (!stickToBottomRef.current) return;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el !== null) el.scrollTop = el.scrollHeight;
    });
  }, []);

  /**
   * 发送失败后查一下宿主是否已经收下了这条用户消息。
   *
   * 查不到（宿主没起来/网络断了）就返回 null——那种情况只能用同一幂等键重发。
   */
  const findPersistedUserMessage = useCallback(
    async (sid: string, clientMessageId: string): Promise<string | null> => {
      try {
        // 只需要最近一页：刚发出去的那条一定在末尾
        const page = await client.listMessages(sid);
        return page.messages.find((m) => m.role === "user" && m.clientMessageId === clientMessageId)?.id ?? null;
      } catch {
        return null;
      }
    },
    [client],
  );

  /**
   * 真正的网络发送。错误原样交给调用方：首发失败要把草稿还回去并给错误条，
   * 重试失败要更新同一条错误条，两者的处理不一样。
   */
  const deliver = useCallback(
    async (
      sid: string,
      text: string,
      clientMessageId: string,
    ): Promise<{ ok: true } | { ok: false; error: unknown }> => {
      // ref 和 state 一起动：selectAgent 只认得了 ref（异步回调里读 state 是旧闭包）
      sendingForRef.current = sid;
      setSendingFor(sid);
      // 左栏的"最后活跃"跟着这一次发送走，别等下一次启动才发现它已经聊天了
      setAgents((list) => list.map((a) => (a.sessionId === sid ? { ...a, lastActiveAt: Date.now() } : a)));
      try {
        await client.sendMessage(sid, text, clientMessageId);
        pendingSendRef.current = null;
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      } finally {
        // 等待期间可能切到别的 Bot 又发了消息，别把别人的"发送中"清掉
        if (sendingForRef.current === sid) sendingForRef.current = null;
        setSendingFor((cur) => (cur === sid ? null : cur));
        // POST 返回就代表这一回合结束了（成功或异常）。error 事件不带 sessionId 时
        // message.completed 可能永远不来，不主动清就会留下一条永远指向旧消息的记录
        streamingRef.current.delete(sid);
        refocusComposer(inputRef.current);
      }
    },
    [client],
  );

  /**
   * **测试开关**：E2E 用它把界面切进离线态（生产里这个全局从来不存在）。
   *
   * 为什么不得不留这个口子：CDP 的 Network.emulateNetworkConditions 能拦住渲染器新发的
   * fetch（实测断网后 fetch 立刻抛 Failed to fetch），但断不掉**已经建立**的事件流——
   * 本地宿主那条 SSE 照旧有数据进来，界面要等 30 秒心跳超时才会察觉（实测断网 20 秒
   * 顶栏仍是"已连接"）。E2E 等不起，也不该为了测试去改 SSE 客户端的重连策略。
   *
   * 只在值**变化**时才写 conn：测试把它拨回 false 之后这个轮询就彻底安静了，
   * 不会每 400ms 把一次真的断线又抹成在线。读到非 boolean（生产）一律什么都不做。
   */
  const lastForcedOfflineRef = useRef<boolean | null>(null);
  useEffect(() => {
    const tick = (): void => {
      // as: 这个全局只由测试注入，类型契约就是"可能是任何值，只认 boolean"
      const forced = (window as { __hibotForceOffline?: unknown }).__hibotForceOffline;
      if (typeof forced !== "boolean" || lastForcedOfflineRef.current === forced) return;
      lastForcedOfflineRef.current = forced;
      setConn(forced ? "offline" : "online");
    };
    // 挂载时先看一眼：测试可能在页面加载前就把它设好了，等 400ms 白等一帧
    tick();
    const timer = setInterval(tick, 400);
    return () => clearInterval(timer);
  }, []);

  /**
   * 把队列里的消息逐条发出去。
   *
   * 抽成函数用在两处：连回来的那一刻，和用户点「重新发送」的那一刻（后者只是把那条放回队首）。
   * 只做发送本身——"恢复了几条"这种连接语义留在调用方，手动重发时弹一条「已恢复连接」是假话。
   */
  const flushOutbox = useCallback(
    async (queue: Outbox): Promise<DrainResult> => {
      // 新的一次补发开始了：上一条的「发送失败」先让开，等这一轮的结论
      setOutboxFailedId(null);
      /*
       * 逐条发，用 deliver 而不是裸 client.sendMessage：
       * "发送中"的停止按钮、左栏活跃时间、输入框焦点与手工发送完全一致，
       * 恢复后用户看到的界面不该因为这条消息是排队来的而少点什么。
       */
      const result = await drain(queue, async (item) => {
        const outcome = await deliver(item.sessionId, item.text, item.clientMessageId);
        if (outcome.ok) {
          // 送到一条就从队列里摘一条：待发气泡跟着消失，用户看到的是"我的话一条条上路了"。
          // 等整队发完才一起跳没的话，那时已经分不清哪句走了、哪句还在。
          setOutbox((current) => ({
            ...current,
            items: current.items.filter((one) => one.clientMessageId !== item.clientMessageId),
          }));
        }
        return outcome;
      });
      setOutbox(result.queue);
      // 永久失败的那条已经不在队列里了：留住它，界面才有东西可说（静默丢是最糟的一种"成功"）
      if (result.discarded.length > 0) setDiscarded((list) => [...list, ...result.discarded]);
      // 停在哪一条就标哪一条：它不是"排队中"，是"这条没发出去"——两者的下一步不一样
      if (result.failure !== null) setOutboxFailedId(result.failure.item.clientMessageId);
      return result;
    },
    [deliver],
  );

  /**
   * 连接状态跳变：断线把黄条放回来，恢复把队列发出去。
   *
   * 只认"跳变"而不是 conn 的当前值：drain 失败时队列不会清空，按值写的话
   * 每次重渲染都会再跑一遍，失败的那条被无限重发——那不是重试，是打自己。
   * 失败就停在原地，等下一次重连（用户会先在错误条上看到原因）。
   */
  useEffect(() => {
    const previous = prevConnRef.current;
    prevConnRef.current = conn;
    if (previous === conn) return;
    if (conn === "offline") {
      everOfflineRef.current = true;
      // 新的一次断线：关掉过的提示要重新出现，丢弃数也从这一刻重新数
      setBannerHidden(false);
      setRecovered(null);
      setOutbox((queue) => (queue.dropped === 0 ? queue : { ...queue, dropped: 0 }));
      return;
    }
    // 启动时的 connecting → online 不是"恢复"：那一刻还没有过任何黄条，没什么好庆祝的
    if (conn !== "online" || previous !== "offline") return;
    if (outbox.items.length === 0) {
      // 队列是空的：不用等任何请求，直接报恢复
      setRecovered(0);
      return;
    }
    void (async () => {
      const result = await flushOutbox(outbox);
      if (result.failure !== null) {
        // 排队的话没送出去不能装作恢复了：给原因，别让用户以为已经发出去了
        dispatch({
          type: "error",
          message: `连接已恢复，但有 ${result.queue.items.length} 条消息没发出去：${errorText(result.failure.error)}`,
        });
        return;
      }
      setRecovered(result.sent);
    })();
    // outbox 进依赖是安全的：上面的 previous === conn 会让"队列变了但连接没变"的重跑立刻退出
  }, [conn, flushOutbox, outbox]);

  /**
   * 「重新发送」：把被放弃的那条放回队列。
   *
   * 在线就立刻补发——用户点这一下就是想让它在这次交互里发出去，等他下次断线重连再发等于没修；
   * 离线只入队，交给连回来那一次 drain（在这里硬撞一次网络只会立刻再失败一次）。
   *
   * 复用入队时那个幂等键：万一"其实已经落库但回包丢了"，宿主按它去重，不会插出第二条。
   */
  const resendDiscarded = useCallback(
    (entry: DiscardedSend): void => {
      const next = enqueue(outbox, entry.item, OUTBOX_LIMIT);
      // 气泡上的时刻重记一次：出队那条的入队时刻在上面那个清理 effect 里被删掉了
      outboxAtRef.current.set(entry.item.clientMessageId, Date.now());
      setOutbox(next);
      setDiscarded((list) => list.filter((one) => one.item.clientMessageId !== entry.item.clientMessageId));
      if (conn === "online") void flushOutbox(next);
    },
    [conn, flushOutbox, outbox],
  );

  /**
   * 丢了消息就把黄条放回来。
   *
   * 用户关掉的是"离线"这条提示，不是"你写的话被丢了"这件事——静默丢是这条功能
   * 最不能有的行为，所以哪怕他刚关掉，这一条也要重新出现并说清丢了几条。
   */
  useEffect(() => {
    if (outbox.dropped > 0) setBannerHidden(false);
  }, [outbox.dropped]);

  /**
   * 入队时刻只跟着还在排队的那几条走。
   *
   * 发出去的、超上限被丢掉的立刻忘掉：这张表没有清理路径的话，
   * 一个常年在用的窗口会把它攒成一张只增不减的名单。
   */
  useEffect(() => {
    const live = new Set(outbox.items.map((item) => item.clientMessageId));
    for (const id of outboxAtRef.current.keys()) if (!live.has(id)) outboxAtRef.current.delete(id);
  }, [outbox]);

  /** 绿条自己让开：它是个"刚才通了"的确认，不是常驻状态条 */
  useEffect(() => {
    if (recovered === null) return;
    const timer = setTimeout(() => setRecovered(null), RECOVERED_HIDE_MS);
    return () => clearTimeout(timer);
  }, [recovered]);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || sessionId === null || loadingSession || sendingForRef.current !== null) return;
    const sid = sessionId;
    setDraft("");
    draftRef.current = "";
    draftsRef.current.delete(sid);
    // 草稿清空后联想必须跟着复位，否则下一次打开输入框还挂着上一次的候选
    setCaret(0);
    setMentionHidden(false);
    setSkillPickerHidden(false);
    setSkillIndex(0);
    setMentionIndex(0);
    /*
     * 断网了：不进网络，直接排队。
     *
     * 幂等键在这里就生成——宿主按它去重，所以"发出去但回包丢了"的重发不会变成两条。
     * 而排队期间用户可能把同一句话又敲一遍再发，那是两句话，各给一个键。
     */
    if (conn === "offline") {
      const clientMessageId = crypto.randomUUID();
      // 入队时刻留给气泡上的时间：用户要核对的是"我几点说的"，不是"屏幕上几点画的"
      outboxAtRef.current.set(clientMessageId, Date.now());
      setOutbox((queue) => enqueue(queue, { clientMessageId, sessionId: sid, text }, OUTBOX_LIMIT));
      // 不跟着滚底：消息还没进库，列表里没有新的一条可看——反馈是末尾那条待发气泡（和黄条上的数字）
      return;
    }
    // 同一条草稿重试复用同一个幂等键（见 pendingSendRef 的注释）
    const previous = pendingSendRef.current;
    const clientMessageId = previous?.text === text ? previous.id : crypto.randomUUID();
    pendingSendRef.current = { text, id: clientMessageId };
    const result = await deliver(sid, text, clientMessageId);
    if (result.ok) {
      dispatch({ type: "clear_error" });
      setRetryPlan(null);
      scrollToBottom();
      return;
    }
    // 等待期间可能已经切到别的会话：A 的报错与草稿不能出现在 B 的界面上
    if (activeSessionRef.current !== sid) return;
    const message = errorText(result.error);
    dispatch({ type: "error", message });
    // 失败不该顺手把用户刚打的字清掉：他什么都没写错。用户已经开始写新的就不覆盖
    setDraft((cur) => (cur === "" ? text : cur));
    const persistedMessageId = await findPersistedUserMessage(sid, clientMessageId);
    if (activeSessionRef.current !== sid) return;
    setRetryPlan({
      error: message,
      action: planSendFailure({ text, clientMessageId, persistedMessageId }),
    });
  }, [conn, deliver, draft, findPersistedUserMessage, loadingSession, scrollToBottom, sessionId]);

  /**
   * 错误条上的动作。
   *
   * 重试失败只更新同一条错误条（不叠第二条 toast，也不把已产出的内容清掉）；
   * 4xx 这类"再点也没用"的失败不再给按钮。
   */
  const retry = useCallback(async () => {
    if (retrying || retryPlan === null || sendingForRef.current !== null) return;
    const sid = activeSessionRef.current;
    if (sid === null) return;
    const plan = retryPlan;
    setRetrying(true);
    try {
      if (plan.action.kind === "send") {
        const result = await deliver(sid, plan.action.text, plan.action.clientMessageId);
        if (result.ok) {
          dispatch({ type: "clear_error" });
          setRetryPlan(null);
          scrollToBottom();
          return;
        }
        if (activeSessionRef.current !== sid) return;
        const message = errorText(result.error);
        dispatch({ type: "error", message });
        // 这次失败可能说明服务器其实已经收下了：再查一次，能重跑就切到「重新生成」
        const persistedMessageId = await findPersistedUserMessage(sid, plan.action.clientMessageId);
        if (activeSessionRef.current !== sid) return;
        setRetryPlan({
          error: message,
          action: planSendFailure({
            text: plan.action.text,
            clientMessageId: plan.action.clientMessageId,
            persistedMessageId,
          }),
        });
        return;
      }
      // 重新生成：用户消息不再插一遍，只让宿主重跑助手回合
      sendingForRef.current = sid;
      setSendingFor(sid);
      try {
        await client.retryMessage(sid, plan.action.messageId);
        dispatch({ type: "clear_error" });
        setRetryPlan(null);
        scrollToBottom();
      } catch (error) {
        if (activeSessionRef.current !== sid) return;
        const message = errorText(error);
        dispatch({ type: "error", message });
        // 已有回复的 409 再点也还是 409：只保留原因，不再给按钮
        setRetryPlan(canRetryAgain(error) ? { error: message, action: plan.action } : null);
      } finally {
        if (sendingForRef.current === sid) sendingForRef.current = null;
        setSendingFor((cur) => (cur === sid ? null : cur));
        streamingRef.current.delete(sid);
        refocusComposer(inputRef.current);
      }
    } finally {
      setRetrying(false);
    }
  }, [client, deliver, findPersistedUserMessage, retrying, retryPlan, scrollToBottom]);

  // 中断不等于回滚：已经出现的字和已经执行的工具都留着，这就是真实发生的事情
  const stop = useCallback(async () => {
    if (!sessionId) return;
    try {
      await client.interrupt(sessionId);
    } catch (error) {
      dispatch({ type: "error", message: errorText(error) });
    }
  }, [client, sessionId]);

  // 引用稳定：面板靠它挂 Esc 监听，App 每来一个 token 都重渲染，重挂监听没有意义
  const closeSettings = useCallback(() => setSettingsSection(null), []);
  const closeTasks = useCallback(() => setTasksOpen(false), []);
  /**
   * 任务中心空态的引导动作：把示例命令填进输入框。
   *
   * 只填不发——发出去是用户的决定；关掉面板是为了让他看见输入框里多了一句话。
   */
  const useTaskExample = useCallback((command: string) => {
    setTasksOpen(false);
    setDraft(`帮我跑一下这个命令，跑完把结果告诉我：${command}`);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);
  const closeApprovals = useCallback(() => setApprovalsOpen(false), []);

  /**
   * 面板里就地审批。
   *
   * 不复用会话底部那张卡的 decide：那张卡会"乐观移除"，靠的是 reducer 里那份 approvals；
   * 面板里这份是独立的跨会话列表，直接重拉更简单，也不会两边状态打架。
   */
  const decideFromPanel = useCallback(
    async (approvalId: string, decision: "once" | "task" | "always" | "deny") => {
      setApprovalsActionError(null);
      try {
        await client.decideApproval(approvalId, decision);
      } catch (error) {
        // 错误留在面板里。审批可能仍是 pending，下面的重拉会把它放回列表
        setApprovalsActionError(errorText(error));
      }
      await refreshApprovals();
    },
    [client, refreshApprovals],
  );

  const revokeGrant = useCallback(
    async (fingerprint: string) => {
      setApprovalsActionError(null);
      try {
        await client.revokeGrant(fingerprint);
      } catch (error) {
        setApprovalsActionError(errorText(error));
      }
      // 撤销要真的生效：重拉一次，别只在界面上把它划掉
      await refreshApprovals();
    },
    [client, refreshApprovals],
  );
  const closeBotForm = useCallback(() => setBotFormTarget(null), []);

  const closeSessions = useCallback(() => setSessionsOpen(false), []);

  /**
   * 切到某个已有会话。
   *
   * 先关面板再载入：载入失败的红字属于对话区，被面板压着就没人看得到；
   * 而"点了还没换"那一小段里对话区仍留着上一个会话的内容，和切换 Bot 是同一表现。
   */
  const switchSession = useCallback(
    (session: SessionSummary) => {
      setSessionsOpen(false);
      if (currentAgent === null) return;
      const seq = (loadSeqRef.current += 1);
      void loadSession(currentAgent, session.id, seq, session);
    },
    [currentAgent, loadSession],
  );

  /**
   * 在面板里新建对话。
   *
   * 成功返回 null（面板据此收起来），失败把人话留在面板里：宿主离线、Bot 刚被归档
   * 这类原因和对话内容无关，甩到消息区只会让人以为聊天坏了。
   */
  const newSession = useCallback(async (): Promise<string | null> => {
    if (currentAgent === null) return "还没选中 Bot";
    // 先占 seq：建会话要走网络，这段窗口里用户要是点了别的会话，这次新建就该让位
    const seq = (loadSeqRef.current += 1);
    // 建会话要等一次网络往返。这段窗口里如果用户直接回车，消息会发到上一个会话——
    // 先把手里的会话摘掉（输入框随之禁用），建好之后再由 loadSession 交还。
    rememberDraft();
    const fallbackSessionId = currentAgent.sessionId;
    // 新建会话也是一次切换：旧会话滚到哪，切回来时要能恢复
    if (activeSessionRef.current !== null) rememberScroll(activeSessionRef.current);
    activeSessionRef.current = null;
    setSessionId(null);
    try {
      const created = await client.createSession(currentAgent.id);
      // 被后来的点击作废了就不再改本地状态：那时用户已经选定别的会话了
      if (seq !== loadSeqRef.current) return null;
      setAgents((list) =>
        list.map((a) =>
          a.id === currentAgent.id ? { ...a, sessionId: created.id, lastActiveAt: Date.now() } : a,
        ),
      );
      await loadSession(currentAgent, created.id, seq, created);
      return null;
    } catch (error) {
      // 建失败：把会话还回原来的那个，否则界面停在"没有对话"而用户什么也没点错
      if (seq === loadSeqRef.current && fallbackSessionId !== null) {
        void loadSession(currentAgent, fallbackSessionId, seq, null);
      }
      return errorText(error);
    }
  }, [client, currentAgent, loadSession, rememberDraft, rememberScroll]);
  newSessionRef.current = () => void newSession();

  /**
   * 新建群聊。
   *
   * 主 Bot 是当前这只，其余是勾选的同事。建完直接载入：用户刚点完「创建」，
   * 停在旧会话上会以为没成功。失败把人话交给弹层显示。
   */
  const createGroup = useCallback(
    async (participantIds: string[], title: string): Promise<void> => {
      if (currentAgent === null) throw new Error("还没选中 Bot");
      const seq = (loadSeqRef.current += 1);
      const created = await client.createSession(currentAgent.id, title, participantIds);
      setGroupOpen(false);
      setAgents((list) =>
        list.map((a) =>
          a.id === currentAgent.id ? { ...a, sessionId: created.id, lastActiveAt: Date.now() } : a,
        ),
      );
      await loadSession(currentAgent, created.id, seq, created);
    },
    [client, currentAgent, loadSession],
  );

  /**
   * 点了搜索结果里的某条命中：关面板，跳到它所在的会话。
   *
   * AgentSummary 从 agents 里按 hit.agentId 找，而不是直接用 currentAgent：
   * 搜索现在只查当前 Bot，但命中自己带着 agentId，以后放开跨 Bot 搜索时这里不用改。
   * 会话对象传 null——搜索接口只回片段，手里没有标题；打开一次面板就校正了。
   */
  const openSearchHit = useCallback(
    (hit: SearchHit) => {
      setSessionsOpen(false);
      const agent = agents.find((a) => a.id === hit.agentId) ?? currentAgent;
      if (agent === null) return;
      const seq = (loadSeqRef.current += 1);
      void loadSession(agent, hit.sessionId, seq, null);
    },
    [agents, currentAgent, loadSession],
  );

  /**
   * 面板里刚删掉一个会话。
   *
   * 删的是当前这个时才要换地方，而且必须重拉一次列表来决定去哪：面板手里那份
   * 可能是删除前的，宿主那边"当前会话"也跟着变了，凭本地状态猜会和宿主说岔。
   * 一个都不剩时就新建一个——停在"没有对话"上，用户下一步只能自己再点一次新建。
   */
  const forgetSession = useCallback(
    async (deletedId: string) => {
      if (deletedId !== activeSessionRef.current) return;
      const agent = currentAgent;
      if (agent === null) return;
      try {
        const remaining = await client.listSessions(agent.id);
        const next = remaining[0];
        if (next === undefined) {
          await newSession();
          return;
        }
        const seq = (loadSeqRef.current += 1);
        await loadSession(agent, next.id, seq, next);
      } catch (error) {
        dispatch({ type: "error", message: errorText(error) });
      }
    },
    [client, currentAgent, loadSession, newSession],
  );

  /**
   * 面板拉到列表后校正顶栏标题。
   *
   * 按 agent.sessionId 恢复出来的会话，本地手里只有 id；标题只有这份列表能拿到。
   * 不校正的话顶栏会一直显示兜底的「新对话」，跟用户正在聊的那个对不上。
   */
  const syncSessionTitle = useCallback((sessions: SessionSummary[]) => {
    const current = sessions.find((s) => s.id === activeSessionRef.current);
    if (current !== undefined) setCurrentSession(current);
  }, []);

  /** 换掉左栏里那一条。顶栏和编辑弹层的初值都读这份列表，只改弹层里的表单会对外面说假话 */
  const replaceAgent = useCallback((agent: AgentSummary) => {
    setAgents((list) => list.map((a) => (a.id === agent.id ? agent : a)));
  }, []);

  const decide = useCallback(
    async (approvalId: string, decision: "once" | "task" | "always" | "deny") => {
      // 先乐观移除卡片：连点两次会变成两个请求，第二个必然 409
      dispatch({ type: "approval_decided", approvalId });
      try {
        await client.decideApproval(approvalId, decision);
      } catch (error) {
        dispatch({ type: "error", message: errorText(error) });
        // 请求失败时卡片不能就这么消失：宿主那边还是 pending，用户得能再点一次
        const sid = activeSessionRef.current;
        if (sid !== null) {
          const approvals = await client.listApprovals(sid).catch(() => null);
          if (approvals !== null) dispatch({ type: "approvals", approvals });
        }
      }
    },
    [client],
  );

  /**
   * 面板挂载用的组件：到货了是真组件（同一帧挂上），没到货退回 React.lazy
   * （由面板自己的 Suspense 边界出占位）。为什么不是直接用 React.lazy：见
   * components/lazy-panels.ts 顶部那段取证——lazy 首次渲染必然挂起，
   * 重试要等下一帧，窗口不可见时那一帧是 300ms。
   */
  const Settings = mountablePanel(panels.settings, LazySettingsPanel);
  const Approvals = mountablePanel(panels.approvals, LazyApprovalsPanel);
  const Tasks = mountablePanel(panels.tasks, LazyTasksPanel);
  const Archived = mountablePanel(panels.archived, LazyArchivedPanel);
  const Sessions = mountablePanel(panels.sessions, LazySessionsPanel);
  const GroupCreate = mountablePanel(panels.group, LazyGroupCreateModal);
  const Keymap = mountablePanel(panels.keymap, LazyKeymapOverlay);
  const BotForm = mountablePanel(panels.botForm, LazyBotFormModal);

  /*
   * 正文错误态只认当前这段对话（见 chatLoadErrorFor 的注释）。
   * 用它算一次、两个地方（显示与否、显示的原因）读同一个值，
   * 免得"错误态可见"和"有对话可重读"哪天各说各话。
   */
  const chatLoadError = chatLoadErrorFor(sessionId, sessionLoadError);

  return (
    // data-window-id：多窗口下这扇页面的身份（值来自 preload）。取不到就不带这个属性
    <div className="shell" data-window-id={WINDOW_ID ?? undefined}>
      <header className="topbar">
        <div className="topbar__left">
          {/*
            窄窗才有这颗按钮（宽窗由 CSS 藏起来，见样式 99-responsive.css）。
            900px 以下左栏收成抽屉，没有它就再也回不到 Bot 列表。
            纯图标，语义交给 aria-label；aria-expanded 说明抽屉当前是开是关。
          */}
          <button
            ref={sidebarToggleRef}
            type="button"
            className="btn btn--ghost btn--sm topbar__menu"
            onClick={() => setSidebarOpen((open) => !open)}
            aria-label="打开 Bot 列表"
            aria-expanded={sidebarOpen}
            title="Bot 列表"
            data-testid="sidebar-toggle"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path
                d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
              />
            </svg>
          </button>
          <span className="brand">HiBot</span>
          {/*
            当前在跟谁说话，一眼能看到；它同时是「Bot 设置」的入口——
            改名、改人格的地方就放在这个 Bot 自己的名字上，不用教用户去别处找。
            current-bot 的文本节点必须留着：e2e 靠它断言顶栏显示的是哪个 Bot。
          */}
          <button
            type="button"
            className="topbar__bot"
            onClick={() => {
              if (currentAgent !== null) {
                openPanel("botForm", () => setBotFormTarget({ mode: "edit", agent: currentAgent }));
              }
            }}
            disabled={currentAgent === null}
            aria-label={currentAgent === null ? "Bot 设置" : `Bot 设置：${currentAgent.name}`}
            title="Bot 设置"
            data-testid="bot-edit"
          >
            <span className="topbar__bot-id" data-testid="current-bot">
              {currentAgent ? (
                <>
                  <BotAvatar agent={currentAgent} size={18} />
                  <span className="topbar__bot-name">{currentAgent.name}</span>
                </>
              ) : (
                ""
              )}
            </span>
          </button>
          {/*
            「记忆」：这个同事记得你什么。放在 Bot 设置旁边，
            因为它和人格一样属于"这只 Bot 是谁"的一部分，而不是聊天本身。
          */}
          <button
            type="button"
            className="btn topbar__memory"
            onClick={() => {
              if (currentAgent !== null) setMemoryAgentId(currentAgent.id);
            }}
            disabled={currentAgent === null}
            title="看看这个同事记得你什么，也可以直接改"
            data-testid="open-memory"
          >
            记忆
          </button>
          {/*
            「对话」入口放在 Bot 名字旁边：它回答的是"我在跟哪个同事聊哪件事"的后半截。
            按钮文本就是当前会话标题——不显示标题的话，用户打开面板之前根本不知道自己
            在哪个话题里，也想不到一个 Bot 可以有好几个对话。
          */}
          <button
            type="button"
            className="btn btn--ghost btn--sm topbar__sessions"
            onClick={() => openSessions(false)}
            disabled={currentAgent === null}
            title="当前对话 · 点击切换或新建（Ctrl+K 搜索）"
            aria-label={`当前对话：${sessionTitle(currentSession)}`}
            data-testid="open-sessions"
          >
            <span className="topbar__sessions-label">对话</span>
            {sessionTitle(currentSession) === "新对话" ? null : (
              <span className="topbar__sessions-title">{sessionTitle(currentSession)}</span>
            )}
            {/* 群聊与单聊在顶栏就要能分清：同一个标题下，一个是私聊，一个是几个人在听 */}
            {currentSession !== null && currentSession.participants.length > 1 ? (
              <span
                className="topbar__group"
                title={`群聊：${currentSession.participants
                  .map((id) => agentById.get(id)?.name)
                  .filter((name): name is string => name !== undefined)
                  .join("、")}`}
                data-testid="group-badge"
              >
                👥 {currentSession.participants.length}
              </span>
            ) : null}
          </button>
        </div>
        <div className="topbar__actions">
          <span className={`pill pill--${conn === "online" ? "ok" : conn === "offline" ? "bad" : "idle"}`}>
            <span className="pill__dot" aria-hidden="true" />
            {conn === "online" ? "已连接" : conn === "offline" ? "未连接" : "连接中"}
          </span>
          <button
            // 徽标是绝对定位的，按钮自己要开定位，否则它会飘到最近的定位祖先上去
            className="btn btn--ghost btn--sm topbar__jobs"
            onClick={() => openPanel("tasks", () => setTasksOpen(true))}
            data-testid="open-jobs"
          >
            任务
            {/*
              这次刷新失败就整块不画：保留旧数字等于替一次没读到背书。
              用 tasksError 而不是"此刻在请求"判断——请求中它保持上一次的值，
              所以每 5 秒的轮询不会让徽标闪一下；只有真的失败才收起。
            */}
            {tasksError === null && runningTasks > 0 ? (
              <span className="badge" data-testid="jobs-badge">
                {runningTasks}
              </span>
            ) : null}
          </button>
          <button
            className="btn btn--ghost btn--sm topbar__approvals"
            onClick={() => {
              // 打开时再拉一次：别让用户对着一个可能已经过期的数字。
              // 与 chunk 预取并行发，两者互不等待——审批列表本身也要一次往返
              void refreshApprovals();
              openPanel("approvals", () => setApprovalsOpen(true));
            }}
            title="查看待你处理的审批（Ctrl+3）"
            aria-label="待你处理"
            data-testid="open-approvals"
          >
            待你处理
            {/*
              与任务徽标同一条规矩：读失败就隐藏（首次失败本来也是隐藏），
              不拿上一次的旧数字冒充"现在还有这些"。刷新途中 approvalsError 不变，不会闪。
            */}
            {approvalsError === null && pending.length > 0 ? (
              <span className="badge" data-testid="approval-badge">
                {pending.length}
              </span>
            ) : null}
          </button>
          <button
            className="btn btn--ghost btn--sm topbar__settings"
            onClick={() => openPanel("settings", () => setSettingsSection("providers"))}
            data-testid="open-settings"
          >
            设置
          </button>
        </div>
      </header>

      {/* workspace--drawer 只在窄窗有样式（见 99-responsive.css 的媒体查询） */}
      <div className={sidebarOpen ? "workspace workspace--drawer" : "workspace"}>
        {/*
          遮罩：只在 drawer 打开时挂上，点它关闭。宽窗下它 display: none，
          所以"开着抽屉把窗口拉宽"不会在对话区上留一层挡住内容的半透明灰。
          它对读屏是隐藏的、也不进 Tab 序——键盘用户走 Esc，遮罩只是鼠标的落点。
        */}
        {sidebarOpen ? (
          <div
            className="workspace__scrim"
            aria-hidden="true"
            onClick={() => setSidebarOpen(false)}
            data-testid="sidebar-scrim"
          />
        ) : null}
        {/* tabIndex=-1：只做程序化聚焦的落点（打开抽屉时焦点进这里，读屏才会念出「Bot 列表」） */}
        <aside
          className="sidebar"
          aria-label="Bot 列表"
          ref={sidebarRef}
          tabIndex={-1}
          data-collapsed={sidebarCollapsed}
        >
          <div className="sidebar__title">
            <span>Bot</span>
            {agents.length === 0 ? null : <span className="sidebar__count">{agents.length} 个</span>}
          </div>
          {agents.length === 0 ? null : (
            <label className="sidebar__search">
              <SearchIcon />
              <input
                value={botQuery}
                onChange={(event) => setBotQuery(event.target.value)}
                placeholder="搜索同事"
                aria-label="搜索同事"
                spellCheck={false}
                data-testid="bot-search"
              />
              {botQuery === "" ? null : (
                <button
                  type="button"
                  className="sidebar__search-clear"
                  aria-label="清空搜索"
                  onClick={() => setBotQuery("")}
                >
                  ×
                </button>
              )}
            </label>
          )}
          <ul className="bot-list" data-testid="bot-list">
            {visibleAgents.map((agent) => {
              const active = agent.id === currentAgentId;
              return (
                <li key={agent.id}>
                  {/*
                    一行里两个按钮：主按钮负责选中，归档按钮只在自己那一格里。
                    归档按钮不放进主按钮内部——按钮不能嵌套按钮，读屏也只会把它念成一个整体。
                  */}
                  <div className="bot-row" data-testid="bot-row">
                    <button
                      type="button"
                      className={`bot-item${active ? " bot-item--active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        // 窄窗下点 Bot 是想看对话：抽屉顺势收起，别让它挡着正文
                        setSidebarOpen(false);
                        void selectAgent(agent);
                      }}
                      data-testid="bot-item"
                    >
                      <BotAvatar agent={agent} size={18} />
                      {(() => {
                        const waiting = pending.some((approval) => approval.agentId === agent.id);
                        const status = agent.id !== currentAgentId
                          ? (waiting ? "waiting" : "idle")
                          : state.error !== null
                            ? "failed"
                            : waiting
                              ? "waiting"
                              : state.streamingId !== null || state.typingAgentIds.length > 0
                                ? "running"
                                : "idle";
                        return status === "idle" ? null : (
                          <span
                            className={`bot-item__status bot-item__status--${status}`}
                            data-testid="bot-status"
                            data-state={status}
                            aria-label={status === "running" ? "正在回复" : status === "waiting" ? "等待确认" : "回复失败"}
                            title={status === "running" ? "正在回复" : status === "waiting" ? "等待确认" : "回复失败"}
                          />
                        );
                      })()}
                      <span className="bot-item__name">{agent.name}</span>
                      <span className="bot-item__meta">{formatLastActive(agent.lastActiveAt, Date.now())}</span>
                    </button>
                    {/* 默认 Bot 不给归档入口：它每次启动都会被恢复回来，给个按钮只会让人以为删得掉 */}
                    {agent.id === "default" ? null : (
                      <button
                        type="button"
                        className="bot-row__archive"
                        aria-label={`归档 ${agent.name}`}
                        title="归档"
                        onClick={() => {
                          setArchiveError(null);
                          setArchiveTarget(agent);
                        }}
                        data-testid="bot-archive"
                      >
                        <ArchiveIcon />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
            {/*
              四种状态必须分开（HIB-052）：拉取中 / 拉取失败 / 真的没有 / 有内容。
              以前只有"空"与"载入中"两种，listAgents 失败一次就永久停在「没有 Bot」——
              数据其实在库里，用户却以为自己的同事全没了（债务表点名的那条假空态）。
            */}
            {agentsError !== null ? (
              <li>
                <ErrorState
                  title="没能读到你的同事"
                  detail={agentsError}
                  onRetry={() => void loadAgents(currentAgentId)}
                  retrying={agentsLoading}
                  testId="bot-list-error"
                  retryTestId="bot-list-retry"
                />
              </li>
            ) : agentsLoading && agents.length === 0 ? (
              <li>
                <Skeleton lines={4} label="正在读取同事列表" testId="bot-list-skeleton" />
              </li>
            ) : agents.length === 0 ? (
              <li>
                <EmptyState
                  title="还没有同事"
                  hint="点下面的「+ 新建 Bot」，或者走一遍启动向导。"
                  testId="bot-list-empty"
                />
              </li>
            ) : visibleAgents.length === 0 ? (
              <li>
                <p className="sidebar__no-match">没有匹配的同事</p>
              </li>
            ) : agents.length === 1 && botQuery === "" ? (
              <li className="sidebar__solo-hint">
                需要不同分工时，点下方「+ 新建 Bot」再添几位同事
              </li>
            ) : null}
          </ul>
          <div className="sidebar__footer">
            <button
              className="btn btn--ghost btn--sm sidebar__new"
              onClick={() => openPanel("botForm", () => setBotFormTarget({ mode: "create" }))}
              data-testid="bot-new"
            >
              + 新建 Bot
            </button>
            <button
              className="btn btn--ghost btn--sm sidebar__archived"
              onClick={() => {
                // 打开时再拉一次：数字可能已经过期了
                void refreshArchived();
                openPanel("archived", () => setArchivedOpen(true));
              }}
              data-testid="open-archived"
            >
              {/*
                读失败时连括号都不给：这个数字是左栏唯一一处"有几件事"，写 0 会让用户
                以为归档区是空的。读成功且真的是 0 时照样写 0（确实没有归档）。
              */}
              {archiveCountLabel(
                archived.length,
                archivedError !== null ? "error" : archivedLoaded ? "ok" : "loading",
              )}
            </button>
          </div>
        </aside>

        <main className="main">
          {/*
            离线黄条挂在正文区顶部（顶栏之下）：断网时用户仍然要能查资料、把话打完，
            所以它不是遮罩、也不拦截任何点击——它只占自己那 28px，出现和消失都不盖住内容。
          */}
          {bannerPhase === null ? null : (
            <OfflineBanner
              phase={bannerPhase}
              pending={outbox.items.length}
              dropped={outbox.dropped}
              sent={recovered ?? 0}
              onClose={() => setBannerHidden(true)}
            />
          )}
          <div className="chat-wrap">
            <div
              className="chat"
              ref={scrollRef}
              onScroll={handleScroll}
              data-testid="chat-scroll"
              data-scroll-viewport="true"
            >
              {state.messages.length === 0 ? (
                /*
                  三种空态必须分得开（HIB-052）：没有 Bot / 没配模型 / 真的还没聊过。
                  以前"没配模型"和"没有 Bot"都混在一句话里，用户按提示去新建 Bot
                  却发现新建完还是聊不了——因为他真正缺的是一个模型。
                  外层 .empty 负责"居中在正文区"的定位，三个分支共用它。
                */
                <div className="empty">
                  {/*
                    先分"还在读"与"没读到"，最后才是三种空态（HIB-153）。
                    顺序有讲究：没有历史不等于没有同事——载入中就先画「跟小周说点什么」，
                    用户会以为这段对话是空的；读失败却画空态，等于把记录弄丢了还不告诉他。
                  */}
                  {loadingSession || (agentsLoading && agents.length === 0) ? (
                    <DelayedSkeleton lines={5} label="正在读取这段对话" testId="chat-skeleton" />
                  ) : chatLoadError !== null ? (
                    // 有错误就一定有出口：chatLoadErrorFor 保证此刻 sessionId 非 null，
                    // 而 loadSession 早就把 id 落下了——「重试」重读的就是这段对话本身
                    <ErrorState
                      title="没能读到这段对话"
                      detail={chatLoadError}
                      onRetry={retryLoadSession}
                      testId="chat-load-error"
                      retryTestId="chat-load-retry"
                    />
                  ) : agentsError !== null ? (
                    /*
                     * 左栏已经在说"没能读到你的同事"，正文这里再说一遍被 HIB-052 刻意避过：
                     * 两块红字只会让人不知道该点哪儿。但什么都不说更糟——正文会写
                     * 「跟「HiBot」说点什么」，而 HiBot 可能根本没被读出来。
                     *
                     * 所以这里用**空态**而不是错误态（不铺红底、不写异常串），
                     * 一句话 + 一个重试；异常细节留在左栏那一条里。
                     */
                    <EmptyState
                      title="没能读到你的同事"
                      hint="不是它们被删了，是这次没读出来。点重试再拉一次。"
                      action={{
                        label: "重试",
                        onClick: () => void loadAgents(currentAgentId),
                        testId: "chat-agents-retry",
                      }}
                      testId="chat-agents-error"
                      titleClassName="empty__title"
                    />
                  ) : noBot ? (
                    <EmptyState
                      title="现在没有可聊的同事"
                      hint="点左下角「+ 新建 Bot」建一个；之前归档过的，可以在「已归档」里请回来。"
                      action={{
                        label: "新建 Bot",
                        onClick: () => setBotFormTarget({ mode: "create" }),
                        testId: "bot-empty-create",
                      }}
                      testId="bot-empty"
                      titleClassName="empty__title"
                    />
                  ) : modelReady === false ? (
                    <EmptyState
                      title="先接上你自己的模型"
                      hint="填上网关地址、模型名和 API Key，就能开始了。密钥只加密存在这台机器上，界面只显示尾号。"
                      action={{
                        label: "去配模型",
                        onClick: () => setSettingsSection("providers"),
                        testId: "model-empty-settings",
                      }}
                      testId="model-empty"
                      titleClassName="empty__title"
                    />
                  ) : (
                    <>
                      {/*
                        空态第一眼应该回答"我在跟谁说话"：
                        有头像是谁、有人格是干什么的。都没有时才退回一句通用说明。
                        人格可能很长，只取第一行前 60 字——它在这里是"自我介绍"，不是正文。
                      */}
                      {currentAgent === null ? null : (
                        <div className="empty__bot">
                          <BotAvatar agent={currentAgent} size={56} />
                        </div>
                      )}
                      <EmptyState
                        title={`跟「${currentAgent?.name ?? "HiBot"}」说点什么`}
                        {...(emptyStateHint === null ? {} : { hint: emptyStateHint })}
                        testId="chat-empty"
                        titleClassName="empty__title"
                      />
                      {/*
                        三个真实可点的起手式：空态最怕只剩一句话。
                        点击只把话填进输入框、不自动发送——用户还能改，决定权仍在手里。
                      */}
                      <div className="empty__suggestions">
                        {[
                          "整理这周的销售数据，按地区拆开",
                          "读一下这个项目的说明，告诉我它能做什么",
                          "帮我写一封给客户的英文回复",
                        ].map((prompt) => (
                          <button
                            key={prompt}
                            type="button"
                            className="empty__suggestion"
                            onClick={() => {
                              setDraft(prompt);
                              requestAnimationFrame(() => inputRef.current?.focus());
                            }}
                          >
                            {prompt}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <>
                  {/* 只有真还有更早的消息才出现：无更多时按钮消失，别留一个点了没反应的入口 */}
                  {hasMore || loadingOlder ? (
                    <div className="chat__earlier">
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => void loadEarlier()}
                        disabled={loadingOlder}
                        data-testid="load-earlier"
                      >
                        {loadingOlder ? "正在加载更早的消息…" : "加载更早的消息"}
                      </button>
                    </div>
                  ) : null}
                  {/*
                    role=log 让读屏把新回复当"新到达的内容"播报，而不是要求用户自己翻。
                    虚拟化之后屏外的行不在 DOM 里，读屏拿不到"一共有多少条"，
                    所以每一行都带 aria-setsize / aria-posinset 告诉它自己在整个列表里的位置，
                    否则读屏会说"第 3 条，共 3 条"——用户以为上面没有历史了。
                  */}
                  <ul
                    className="thread"
                    role="log"
                    aria-live="polite"
                    aria-relevant="additions"
                    ref={virtual.listRef}
                    data-testid="thread"
                    // 已载入的总条数（含屏外）。虚拟化之后 DOM 里的 .msg 只有窗口那几十个，
                    // 分页是否真的多拉了一页不能靠数 DOM，得看这个数
                    data-total={state.messages.length}
                  >
                    {/*
                      上下占位块撑起被省略的高度，滚动条长度与真实内容一致。
                      aria-hidden：它们不是内容，读屏不该念"空列表项"。
                      高度写内联样式而不是 class：数值每帧都在变，写 CSS 变量还要多一次样式重算。
                    */}
                    <li
                      className="thread__pad"
                      aria-hidden="true"
                      style={{ height: virtual.range.paddingTop }}
                    />
                    {state.messages.slice(virtual.range.start, virtual.range.end).map((m, index) => (
                      <MessageRow
                        key={m.id}
                        message={m}
                        streaming={state.streamingId === m.id}
                        botName={currentAgent?.name ?? "HiBot"}
                        // 群聊里按消息自己的作者署名；查不到（Bot 已归档）时给一个人话
                        author={
                          m.authorAgentId === null
                            ? null
                            : (agentById.get(m.authorAgentId) ?? {
                                name: "已归档的同事",
                                emoji: "👤",
                                avatar: null,
                              })
                        }
                        // 整个列表里的位置，供读屏播报"第 42 条，共 2000 条"
                        posInSet={virtual.range.start + index + 1}
                        setSize={state.messages.length}
                        // 前一条：紧排/松排与日期分隔都靠它判断，行内排版不必再回头查列表
                        prev={state.messages[virtual.range.start + index - 1] ?? null}
                        // 工具卡上的「撤销这一轮」要用它（B0 文件历史）
                        client={client}
                        onCompactionUpdated={(partId, content) => dispatch({ type: "part_updated", partId, content })}
                      />
                    ))}
                    <li
                      className="thread__pad"
                      aria-hidden="true"
                      style={{ height: virtual.range.paddingBottom }}
                    />
                    <TypingIndicator names={typingNames} />
                  </ul>
                </>
              )}

              {/*
                role=alert：这条红字是流式/失败状态的变化，读屏用户不会自己"看到"它。
                data-testid 是给 E2E 的：断言「发送失败」那条气泡点一下之后焦点真的交到了这里。
              */}
              {state.error ? (
                <div ref={errorBarRef} tabIndex={-1} data-testid="error-focus-target">
                  <ErrorBar
                    error={state.error}
                    onOpenUsage={() => openPanel("settings", () => setSettingsSection("usage"))}
                    retryLabel={visibleRetry === null ? null : retryLabel(visibleRetry.action)}
                    retrying={retrying}
                    onRetry={() => void retry()}
                    onClose={() => {
                      dispatch({ type: "clear_error" });
                      setRetryPlan(null);
                    }}
                  />
                </div>
              ) : null}
            </div>
            {/* 上翻时新消息不抢底，用这个漂浮按钮把选择权交回用户 */}
            {showJumpToLatest ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm chat__jump"
                onClick={jumpToLatest}
                data-testid="back-to-latest"
              >
                回到最新
              </button>
            ) : null}
          </div>

          {state.approvals.length > 0 ? (
            <div className="approvals" data-testid="approvals" role="alert" aria-live="assertive">
              {state.approvals.map((a) => (
                <ApprovalCard key={a.id} approval={a} onDecide={decide} />
              ))}
            </div>
          ) : null}

          {/*
            排队中的话：摆在消息流之外、输入框之上。

            放进去（.thread 里）会让"库里有几条""一共多高"这两件事一起算错——虚拟滚动按
            测到的行高推进，而这些行随时会消失。所以单独一列，视觉上接着最后一条消息。
          */}
          {pendingRows.length > 0 ? (
            <ul className="pending" data-testid="pending-queue" aria-label="还没发出去的消息">
              {pendingRows.map((row) => (
                <PendingRow key={row.id} pending={row} onFocusError={focusErrorBar} />
              ))}
            </ul>
          ) : null}

          {/*
            被放弃的消息（永久失败）：它们已经不在队列里了，所以这一块是它们**唯一**的痕迹。

            必须有。用户写的话被丢掉时界面不吭声，是这条功能最不能有的行为——
            他会以为自己只是还在等网络，而那句话已经不存在于任何一个地方了。
          */}
          {discardedHere.length > 0 ? (
            <section className="discarded" data-testid="pending-discarded" role="alert">
              <p className="discarded__text" data-testid="pending-discarded-text">
                {`有 ${discardedHere.length} 条没能发出去：${discardsReason(discardedHere)}。已经放弃，改完可以重发。`}
              </p>
              <ul className="discarded__list">
                {discardedHere.map((entry) => (
                  <li className="discarded__row" key={entry.item.clientMessageId}>
                    {/* 单行截断的那句原文：用户要认得出是哪一条（完整内容在按钮的名字里） */}
                    <span className="discarded__quote" title={entry.item.text}>
                      {briefError(entry.item.text, 40)}
                    </span>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      data-testid="pending-discarded-retry"
                      /*
                       * 几颗都叫「重新发送」的话，读屏（和 E2E）分不清点的是哪一条；
                       * 名字里带上那句话，视觉上的截断就不再是唯一线索。
                       */
                      aria-label={`重新发送这条：${briefError(entry.item.text, 40)}`}
                      onClick={() => resendDiscarded(entry)}
                    >
                      重新发送
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <footer className="composer">
            {skillPickerOpen ? (
              <ul id="skill-list" className="mentions skill-mentions" role="listbox" aria-label="可用技能" data-testid="skill-list">
                {skillMatches.map((skill, index) => (
                  <li key={skill.id} id={`skill-${skill.id}`} role="option" aria-setsize={skillMatches.length} aria-posinset={index + 1}
                    aria-selected={index === Math.min(skillIndex, skillMatches.length - 1)}
                    className={`mentions__item${index === Math.min(skillIndex, skillMatches.length - 1) ? " mentions__item--active" : ""}`}
                    onMouseDown={(event) => { event.preventDefault(); pickSkill(skill); }} data-testid="skill-option">
                    <span className="skill-mentions__main"><strong>{skill.name}</strong><small>{skill.description}</small></span>
                  </li>
                ))}
              </ul>
            ) : null}
            {mentionOpen ? (
              /**
               * 联想列表浮在输入框上方。用 role="listbox" + aria-activedescendant
               * 而不是把焦点移进列表：焦点一离开 textarea，用户正在打的字就断了。
               */
              <ul
                id="mention-list"
                className="mentions"
                role="listbox"
                aria-label="可以 @ 的人"
                data-testid="mention-list"
              >
                {mentionMatches.length === 0 ? (
                  <li className="mentions__empty" role="status" data-testid="mention-empty">
                    没有匹配的群成员
                  </li>
                ) : (
                  mentionMatches.map((target, index) => (
                    <li
                      key={target.id}
                      id={`mention-${target.id}`}
                      role="option"
                      aria-setsize={mentionMatches.length}
                      aria-posinset={index + 1}
                      aria-selected={index === Math.min(mentionIndex, mentionMatches.length - 1)}
                      className={`mentions__item${
                        index === Math.min(mentionIndex, mentionMatches.length - 1)
                          ? " mentions__item--active"
                          : ""
                      }`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        pickMention(target);
                      }}
                      data-testid="mention-option"
                    >
                      <BotAvatar agent={{ emoji: target.emoji, avatar: target.avatar ?? null }} size={20} />
                      <span className="mentions__name">{target.name}</span>
                      {target.role ? <span className="mentions__role">{target.role}</span> : null}
                    </li>
                  ))
                )}
              </ul>
            ) : null}
            <div className="composer__row">
            <textarea
              ref={inputRef}
              className="composer__input"
              value={draft}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={mentionOpen || skillPickerOpen}
               {...(skillPickerOpen && activeSkill !== null
                 ? { "aria-controls": "skill-list", "aria-activedescendant": `skill-${activeSkill.id}` }
                 : {})}
              {...(mentionOpen && activeMention !== null
                ? { "aria-controls": "mention-list", "aria-activedescendant": `mention-${activeMention.id}` }
                : {})}
              // 没有会话时禁用：点了"新对话"到会话建好之间，回车不该把消息发到上一个对话
              disabled={sessionId === null || loadingSession}
              placeholder={
                sessionId === null
                  ? "正在准备对话…"
                  : loadingSession
                    ? "正在读取这段对话…"
                    : "发消息…"
              }
              // placeholder 不算标签：读屏只会念"编辑框"，用户得自己试出来这是发消息的地方
              aria-label="消息内容"
              rows={1}
              onChange={(e) => {
                setDraft(e.target.value);
                setCaret(e.target.selectionStart);
                // 继续打字就重新开始联想（Esc 收起后要能再出现）
                setMentionHidden(false);
                setSkillPickerHidden(false);
                setSkillIndex(0);
                setMentionIndex(0);
              }}
              // 方向键 / 鼠标点击移动光标也要更新：候选是按"光标前那一段"算的
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onKeyDown={(e) => {
                // 中文/日文输入法组词时的回车是"确认候选"，不是"发送"。
                // 不拦这一下，拼音打到一半按回车就把半截句子发出去了。
                if (e.nativeEvent.isComposing) return;

                /**
                 * 联想列表开着时，上下键与回车归列表。
                 *
                 * 这一步必须在发送之前：用户打出 "@小" 再按回车，意思是"就他"，
                 * 不是"把 @小 两个字发出去"。
                 */
                if (mentionOpen || skillPickerOpen) {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const step = e.key === "ArrowDown" ? 1 : -1;
                    if (mentionOpen) {
                      setMentionIndex((cur) => {
                        const next = cur + step;
                        if (next < 0) return mentionMatches.length - 1;
                        if (next >= mentionMatches.length) return 0;
                        return next;
                      });
                    } else {
                      setSkillIndex((cur) => {
                        const next = cur + step;
                        if (next < 0) return skillMatches.length - 1;
                        if (next >= skillMatches.length) return 0;
                        return next;
                      });
                    }
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (mentionOpen && activeMention !== null) pickMention(activeMention);
                    else if (activeSkill !== null) pickSkill(activeSkill);
                    return;
                  }
                }

                /**
                 * Esc 在输入框里逐层退：候选 → 草稿。
                 *
                 * 顺序必须是这个：候选开着时按 Esc 是"我不要这个联想"，草稿还该留着。
                 * 清草稿不关任何面板——输入框本来就不在弹层里，这里拦下之后不再往上抛，
                 * 也就不会误触别处的 Esc（弹层那套挂在 document 上，靠冒泡阶段）。
                 */
                if (e.key === "Escape") {
                  if (mentionOpen) {
                    e.preventDefault();
                    setMentionHidden(true);
                    return;
                  }
                  if (skillPickerOpen) {
                    e.preventDefault();
                    setSkillPickerHidden(true);
                    return;
                  }
                   if (draft !== "") {
                     e.preventDefault();
                    setDraft("");
                    draftRef.current = "";
                    setCaret(0);
                    setMentionHidden(false);
                    setSkillPickerHidden(false);
                    setSkillIndex(0);
                    setMentionIndex(0);
                    // 草稿按会话分开存：清空要连那份一起清，否则切走再切回又冒出来
                    const sid = activeSessionRef.current;
                    if (sid !== null) draftsRef.current.delete(sid);
                    return;
                  }
                  return;
                }

                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              data-testid="composer"
            />
            {sending ? (
              <button className="btn btn--ghost composer__stop" onClick={() => void stop()} data-testid="stop">
                <span className="composer__icon composer__icon--square" aria-hidden="true" />
                停止
              </button>
            ) : (
              <button
                className="btn composer__send"
                onClick={() => void send()}
                disabled={!draft.trim() || sessionId === null || loadingSession}
                data-testid="send"
              >
                发送
                <span className="composer__icon composer__icon--arrow" aria-hidden="true" />
              </button>
            )}
            </div>
            <div className="composer__hintrow" aria-hidden="true">
              <span>Enter 发送 · Shift+Enter 换行</span>
              {draft.length === 0 ? null : <span className="composer__count">{draft.length} 字</span>}
            </div>
          </footer>
        </main>
      </div>

      {approvalsOpen ? (
        <PanelBoundary>
          <Approvals
            client={client}
            pending={pending}
            grants={grants}
            grantsError={grantsError}
            grantsLoading={!grantsLoaded}
            actionError={approvalsActionError}
            pendingError={approvalsError}
            pendingLoading={!approvalsLoaded}
            onRetryPending={refreshApprovals}
            offline={conn === "offline"}
            onClose={closeApprovals}
            onDecide={(id, decision) => void decideFromPanel(id, decision)}
            onRevoke={(fingerprint) => void revokeGrant(fingerprint)}
          />
        </PanelBoundary>
      ) : null}

      {tasksOpen ? (
        <PanelBoundary>
          <Tasks
            client={client}
            tasks={tasks}
            stopping={stoppingTasks}
            loading={!tasksLoaded}
            loadError={tasksError}
            onRetry={refreshTasks}
            offline={conn === "offline"}
            onClose={closeTasks}
            onUseExample={useTaskExample}
            onStop={stopOneTask}
          />
        </PanelBoundary>
      ) : null}

      {archiveTarget ? (
        <ArchiveConfirm
          agent={archiveTarget}
          busy={archiving}
          error={archiveError}
          onCancel={cancelArchive}
          onConfirm={confirmArchive}
        />
      ) : null}

      {archivedOpen ? (
        <PanelBoundary>
          <Archived
            agents={archived}
            loading={!archivedLoaded}
            loadError={archivedError}
            onRetry={refreshArchived}
            onClose={closeArchived}
            onRestore={restoreBot}
          />
        </PanelBoundary>
      ) : null}

      {/* 没有选中 Bot 时不开：面板列的是"这个 Bot 的对话"，空着会让用户以为一个都没有 */}
      {sessionsOpen && currentAgent !== null ? (
        <PanelBoundary>
          <Sessions
            client={client}
            agent={currentAgent}
            agents={agents}
            currentSessionId={sessionId}
            focusSearch={sessionsFocusSearch}
            offline={conn === "offline"}
            onClose={closeSessions}
            onSelect={switchSession}
            onNew={newSession}
            onNewGroup={() => {
              setSessionsOpen(false);
              openPanel("group", () => setGroupOpen(true));
            }}
            onLoaded={syncSessionTitle}
            onSearchHit={openSearchHit}
            onDeleted={forgetSession}
          />
        </PanelBoundary>
      ) : null}

      {groupOpen && currentAgent !== null ? (
        <PanelBoundary>
          <GroupCreate
            client={client}
            currentAgent={currentAgent}
            onClose={() => setGroupOpen(false)}
            onCreate={createGroup}
          />
        </PanelBoundary>
      ) : null}

      {/*
        启动向导（HIB-053）。
        盖在主界面之上而不是替换它：SSE 订阅、会话载入都在主界面里跑，
        第三步发出去的消息要靠它们渲染——换成"向导页 / 主界面页"二选一，
        用户点完示例句会进到一个还没连上的界面，看着像没发出去。
      */}
      {onboardingOpen ? (
        <PanelBoundary>
          <LazyOnboardingWizard
            client={client}
            draft={onboarding}
            bot={
              onboarding.botId === null
                ? (agents[0] ?? null)
                : (agents.find((a) => a.id === onboarding.botId) ?? (agents[0] ?? null))
            }
            onChange={setOnboarding}
            // agentId 由向导给：第二步中途关掉再打开时 draft.botId 还是 null，这里猜不出来
            onSent={finishOnboardingWithSession}
            onFinish={finishOnboarding}
            onSkip={skipOnboarding}
            onBotUpdated={replaceOnboardingBot}
          />
        </PanelBoundary>
      ) : null}

      {keymapOpen ? (
        <PanelBoundary>
          <Keymap platform={platformOf(window.hibot.platform)} onClose={() => setKeymapOpen(false)} />
        </PanelBoundary>
      ) : null}

      {/*
        命令面板宿主（Ctrl+K）。打开状态与键位都在它自己里，App 只给动作——
        面板内容会随"能做什么"一直长，把它塞进 App 会让这个文件继续膨胀。
      */}
      {paletteRequested ? (
        <PanelBoundary>
          <LazyCommandPaletteHost
            initialOpen
            agents={agents}
            currentAgentId={currentAgentId}
            onSelectAgent={(agent) => void selectAgent(agent)}
            onOpenSessions={() => openSessions(true)}
            onNewSession={() => void newSession()}
            onOpenApprovals={() => {
              void refreshApprovals();
              openPanel("approvals", () => setApprovalsOpen(true));
            }}
            onOpenTasks={() => openPanel("tasks", () => setTasksOpen(true))}
            onOpenSettings={() => openPanel("settings", () => setSettingsSection("providers"))}
            onOpenKeymap={() => setKeymapOpen(true)}
            onNewBot={() => openPanel("botForm", () => setBotFormTarget({ mode: "create" }))}
            onOpenChange={setPaletteOpen}
          />
        </PanelBoundary>
      ) : null}

      {memoryAgentId === null ? null : (
        <PanelBoundary>
          <LazyMemoryPanel
            agentId={memoryAgentId}
            agentName={agents.find((agent) => agent.id === memoryAgentId)?.name ?? "这个同事"}
            origin={window.hibot.origin}
            token={window.hibot.token}
            onClose={() => setMemoryAgentId(null)}
          />
        </PanelBoundary>
      )}

      {settingsSection !== null ? (
        <PanelBoundary>
          <Settings
            client={client}
            initialSection={settingsSection}
             currentAgentId={currentAgentId}
            motion={motion}
            onMotionChange={setMotion}
            onClose={closeSettings}
            onSaved={() => {
              void client
                .getModelSettings()
                .then((s) => setModelReady(s.configured))
                .catch(() => {});
            }}
          />
        </PanelBoundary>
      ) : null}

      {botFormTarget ? (
        <PanelBoundary>
          <BotForm
            client={client}
            target={botFormTarget}
            onClose={closeBotForm}
            onAgentUpdated={replaceAgent}
            onSaved={(agent) => {
              setBotFormTarget(null);
              if (botFormTarget.mode === "edit") {
                // 编辑：只换掉列表里那一条。顶栏读的是这份列表，改名/换头像会跟着变
                replaceAgent(agent);
                return;
              }
              // 先关弹层再选中：新 Bot 拉到历史之前，左栏就应该出现并高亮它
              setAgents((list) => [...list, agent]);
              void selectAgent(agent);
            }}
          />
        </PanelBoundary>
      ) : null}
    </div>
  );
}
