import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
  AgentSummary,
  ApprovalSummary,
  GrantSummary,
  JobSummary,
  PersonaVersion,
  ProviderList,
  ProviderSettings,
  SaveProviderInput,
  SearchHit,
  SessionSummary,
} from "@hibot/protocol";
import {
  BOT_EMOJIS,
  BOT_TIER_OPTIONS,
  DEFAULT_BOT_TIER,
  PERSONA_TEMPLATES,
  personaSummary,
  validateBotForm,
  type BotFormValues,
} from "./lib/agents.js";
import { createClient, type ApprovalView, type HibotClient, type MessageView } from "./lib/client.js";
import {
  approvalStatusLabel,
  approvalStatusTone,
  formatDecidedAt,
  isDecided,
} from "./lib/approvals.js";
import { keyLabel, validateModelForm, type ModelFormErrors, type ModelFormValues } from "./lib/settings.js";
import { exportFileName, sessionTitle } from "./lib/sessions.js";
import { formatArchivedAt, formatGrantExpiry, formatLastActive } from "./lib/time.js";
import {
  chatReducer,
  humanArgs,
  initialChatState,
  messageReasoning,
  messageText,
  parseToolCard,
  type ToolCard,
} from "./state/chat.js";

type Conn = "connecting" | "online" | "offline";

/**
 * Bot 表单弹层的目标：新建，或者编辑某一个 Bot。
 *
 * 用带 mode 的对象而不是"agent | null"：新建和编辑共用一套字段，
 * 但提交的接口和标题不同，混成一个可空 Agent 会让每处调用点自己猜现在是什么模式。
 */
type BotFormTarget = { mode: "create" } | { mode: "edit"; agent: AgentSummary };

/** 一次拉多少条已处理审批。50 条足够翻"上周它想动我什么"，再多面板自己就要滚很久 */
const APPROVAL_HISTORY_LIMIT = 50;

/**
 * 搜索防抖。
 *
 * 每敲一个字打一次请求，宿主要拿整段关键词去扫消息表，输入框会变成慢动作；
 * 200ms 是"打完停顿一下结果就出来"的手感，再长会让人以为没反应。
 */
const SEARCH_DEBOUNCE_MS = 200;

/** 错误统一给用户看 message；String(error) 会吐出 "[object Object]"，那种提示等于没给 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 焦点陷阱要管到的元素。
 * summary 必须算进去：它是 <details> 的开关，漏了它键盘就跳不进「看看参数」。
 */
const FOCUSABLE_SELECTOR =
  "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href]";

/** Tab 不该摸到遮罩后面的输入框（设计系统 §4 Dialog：焦点陷阱） */
function keepFocusInside(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab") return;
  const focusables = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * 弹层打开时把焦点收进来，关掉时还给触发它的那个按钮。
 *
 * 只在面板上挂 onKeyDown 是不够的：焦点还留在触发按钮上时，按 Tab 走的是遮罩后面的元素，
 * 焦点陷阱等于没生效，读屏用户也会以为自己还在页面上。Esc 也交给它——
 * 五个弹层原本各抄了一份同样的监听，口径分开写迟早有一处漏。
 */
function useDialogFocus<T extends HTMLElement>(onClose: () => void): React.RefObject<T | null> {
  const dialogRef = useRef<T>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    // 优先聚焦第一个可聚焦元素（输入框或按钮）；没有就聚焦面板本身（面板带 tabIndex={-1}）
    (dialog?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? dialog)?.focus();

    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // 触发它的按钮可能已经不在 DOM 里（比如被归档掉了），那就别抢焦点
      if (opener?.isConnected) opener.focus();
    };
  }, [onClose]);

  return dialogRef;
}

export function App(): React.JSX.Element {
  const client = useMemo(() => createClient(window.hibot.origin, window.hibot.token), []);
  const [conn, setConn] = useState<Conn>("connecting");
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [currentAgentId, setCurrentAgentId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [draft, setDraft] = useState("");
  // 发送状态绑在会话上：切到别的 Bot 时按钮不能还挂着"停止"，那是上一个 Bot 的回合
  const [sendingFor, setSendingFor] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 「对话」面板：同一个 Bot 下的多个会话（一个话题一个），false = 面板关着
  const [sessionsOpen, setSessionsOpen] = useState(false);
  // 新建群聊弹层。群里至少要有两个 Bot——一个人不叫群聊
  const [groupOpen, setGroupOpen] = useState(false);
  // 后台任务：面板关着也要 5 秒拉一次，否则用户发现不了"它还在跑"
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [jobsOpen, setJobsOpen] = useState(false);
  // 点了停止、进程还没退出的任务：按钮要显示"停止中"，不能让人连点
  const [stoppingJobs, setStoppingJobs] = useState<ReadonlySet<string>>(() => new Set());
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
  // null = 弹层关着。编辑要带上那一条 Agent，新建不需要目标
  const [botFormTarget, setBotFormTarget] = useState<BotFormTarget | null>(null);
  // 「需要你」面板：跨会话的待审批 + 已记住的授权。放在 App 里而不是面板里，
  // 因为顶栏那个数字徽标要用同一个来源，两个地方各拉一次迟早显示不一致
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [pending, setPending] = useState<ApprovalSummary[]>([]);
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  // 归档相关。archiveTarget 存整个 Bot 而不只是 id：确认层的标题要写名字和头像
  const [archiveTarget, setArchiveTarget] = useState<AgentSummary | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  // 左栏那个「已归档（N）」的数字取自这里，所以首屏就要拉一次，不能等点开才知道
  const [archived, setArchived] = useState<AgentSummary[]>([]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  // null = 还没问过宿主。未配置时首屏要给引导，否则用户对着一个"能打字但发不出去"的框发愣
  const [modelReady, setModelReady] = useState<boolean | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 事件流只订阅一次，当前会话靠 ref 取：切 Bot 时重建订阅会把正在流式的连接掐掉
  const activeSessionRef = useRef<string | null>(null);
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

  // 左栏、顶栏、对话面板都读这一条：派生值，不另存一份 state，否则要多处手工同步
  const currentAgent = agents.find((a) => a.id === currentAgentId) ?? null;
  // 群聊里每条消息的作者不同，按 id 查一次比每条消息线性扫一遍列表省事
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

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
      setLoadingSession(true);
      setCurrentAgentId(agent.id);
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
        const [messages, approvals, summary] = await Promise.all([
          client.listMessages(sid),
          // 应用重启后审批记录还在库里，切回来要让用户看到"还等你点头"
          client.listApprovals(sid).catch((): ApprovalView[] => []),
          // 只有 id 的恢复路径（重启、搜到别的会话）：标题与群成员都得补一次，
          // 否则顶栏显示"新对话"、群聊徽标不亮——数据在库里，界面却说没有
          session === null ? client.getSession(sid).catch((): SessionSummary | null => null) : Promise.resolve(session),
        ]);
        if (seq !== loadSeqRef.current) return;
        if (summary !== null) setCurrentSession(summary);
        dispatch({ type: "reset", messages, approvals });
        // 切回一个还在流式的会话：重拉的历史里没有"还在写"这回事，光标得从 ref 补回来，
        // 否则用户看到一条停在半截的消息，分不清是断了还是正在生成
        const streamingId = streamingRef.current.get(sid);
        if (
          sendingForRef.current === sid &&
          streamingId !== undefined &&
          messages.some((m) => m.id === streamingId)
        ) {
          dispatch({ type: "streaming", messageId: streamingId });
        }
      } catch (error) {
        if (seq === loadSeqRef.current) dispatch({ type: "error", message: errorText(error) });
      } finally {
        // 被更新的一次载入作废时不要清：新的那次会自己清，提前清会让输入框在旧对话上解锁
        if (seq === loadSeqRef.current) setLoadingSession(false);
      }
    },
    [client],
  );

  /**
   * 选中一个 Bot：有会话就直接载入，没有就现场建一个。
   * 会话在"选中时"建而不是启动时批量建——新建的 Bot 用户可能永远不聊，省一堆空会话。
   */
  const selectAgent = useCallback(
    async (agent: AgentSummary) => {
      const seq = (loadSeqRef.current += 1);
      setCurrentAgentId(agent.id);
      if (agent.sessionId === null) {
        // 建会话要等一次网络往返：这段窗口里不能让回车把消息发到上一个 Bot
        activeSessionRef.current = null;
        setSessionId(null);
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
    [client, loadSession],
  );

  // 1) 健康探测 + 拉 Bot 列表 + 载入第一个 Bot 的会话
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await client.health();
        const list = await client.listAgents();
        if (cancelled) return;
        setAgents(list);
        setConn("online");
        // 归档列表顺手拉一次：左栏那个「已归档（N）」的数字不能等用户点开才准
        void client
          .listArchivedAgents()
          .then((rows) => {
            if (!cancelled) setArchived(rows);
          })
          .catch(() => {
            // 拉不到就先空着：这是个次要数字，不该拖住首屏，点开面板时会再拉一次
          });
        const first = list[0];
        if (first) await selectAgent(first);
        // 拉不到就当未知（不显示引导），不要让一个次要请求拖垮首屏
        const modelSettings = await client.getModelSettings().catch(() => null);
        if (!cancelled) setModelReady(modelSettings?.configured ?? null);
      } catch (error) {
        if (!cancelled) {
          setConn("offline");
          dispatch({ type: "error", message: errorText(error) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, selectAgent]);

  /** 重拉归档列表。归档/恢复之后都调它，别让左栏的数字和面板里的列表各说各话 */
  const refreshArchived = useCallback(async () => {
    try {
      setArchived(await client.listArchivedAgents());
    } catch {
      // 拉不到就留着上一次的数字：把「已归档（3）」清成 0 比数字旧一点更容易误导
    }
  }, [client]);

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
  const refreshApprovals = useCallback(async () => {
    const [nextPending, nextGrants] = await Promise.all([
      client.listPendingApprovals().catch((): ApprovalSummary[] => []),
      client.listGrants().catch((): GrantSummary[] => []),
    ]);
    setPending(nextPending);
    setGrants(nextGrants);
  }, [client]);

  // 启动时先拉一次：应用重启后审批记录还在库里，徽标不能等到下一条事件才亮
  useEffect(() => {
    void refreshApprovals();
  }, [refreshApprovals]);

  /**
   * 后台任务轮询。
   *
   * 任务状态没有事件可订阅，只能拉：面板关着 5 秒一次（徽标要能自己亮起来），
   * 开着 2 秒一次（盯着输出时得像个活的）。只拉列表、不读输出——
   * 每条任务的输出在用户点开时才按 offset 追，不给一堆已结束的任务做空轮询。
   */
  useEffect(() => {
    let cancelled = false;
    const tick = async (): Promise<void> => {
      const list = await client.listJobs().catch(() => null);
      if (cancelled || list === null) return;
      setJobs(list);
      // 已经不在跑的任务从"停止中"里摘掉：按钮状态跟着真实状态走
      setStoppingJobs((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const job of list) if (job.status !== "running") next.delete(job.id);
        return next.size === prev.size ? prev : next;
      });
    };
    void tick();
    const timer = setInterval(() => void tick(), jobsOpen ? 2_000 : 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client, jobsOpen]);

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
      dispatch({ type: "reset", messages: [], approvals: [], seqReset: true });
      return;
    }
    try {
      const [messages, approvals] = await Promise.all([
        client.listMessages(sid),
        client.listApprovals(sid).catch((): ApprovalView[] => []),
      ]);
      // 拉取期间用户可能切走了：迟到的旧会话历史不能整屏盖掉新会话
      if (activeSessionRef.current !== sid) return;
      dispatch({ type: "reset", messages, approvals, seqReset: true });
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
        } else if (event.type === "message.completed") {
          streamingRef.current.delete(event.sessionId);
        }
        if ("sessionId" in event && event.sessionId !== activeSessionRef.current) return;
        dispatch({ type: "event", event });
      },
      (message) => {
        setConn("offline");
        dispatch({ type: "error", message });
      },
      (info) => {
        // 连上了（含重连成功）：状态拨回在线，并清掉"连接已断开"那条已经过时的红字
        setConn("online");
        dispatch({ type: "clear_error" });
        if (info.restarted) {
          // 宿主换了进程，seq 归零：水位不清会被自己丢光新事件
          void reloadCurrent();
          void refreshApprovals();
        }
      },
    );
    return unsubscribe;
  }, [client, refreshApprovals, reloadCurrent]);

  // 3) 贴底才自动滚动（避免打断用户向上翻）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [state.messages]);

  const sending = sessionId !== null && sendingFor === sessionId;
  const runningJobs = jobs.filter((job) => job.status === "running").length;
  // 一个 Bot 都不剩（把最后一个归档掉了）：主区域要说清下一步，别继续吊着"跟 HiBot 说点什么"
  const noBot = agents.length === 0 && conn === "online";

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || sessionId === null || loadingSession || sendingFor === sessionId) return;
    const sid = sessionId;
    // ref 和 state 一起动：selectAgent 只认得了 ref（异步回调里读 state 是旧闭包）
    sendingForRef.current = sid;
    setSendingFor(sid);
    setDraft("");
    // 同一条草稿重试复用同一个幂等键（见 pendingSendRef 的注释）
    const previous = pendingSendRef.current;
    const clientMessageId = previous?.text === text ? previous.id : crypto.randomUUID();
    pendingSendRef.current = { text, id: clientMessageId };
    // 左栏的"最后活跃"跟着这一次发送走，别等下一次启动才发现它已经聊天了
    setAgents((list) => list.map((a) => (a.sessionId === sid ? { ...a, lastActiveAt: Date.now() } : a)));
    try {
      await client.sendMessage(sid, text, clientMessageId);
      pendingSendRef.current = null;
    } catch (error) {
      dispatch({ type: "error", message: errorText(error) });
      // 失败不该顺手把用户刚打的字清掉：他什么都没写错。用户已经开始写新的就不覆盖
      setDraft((cur) => (cur === "" ? text : cur));
    } finally {
      // 等待期间可能切到别的 Bot 又发了消息，别把别人的"发送中"清掉
      if (sendingForRef.current === sid) sendingForRef.current = null;
      setSendingFor((cur) => (cur === sid ? null : cur));
      // POST 返回就代表这一回合结束了（成功或异常）。error 事件不带 sessionId 时
      // message.completed 可能永远不来，不主动清就会留下一条永远指向旧消息的记录
      streamingRef.current.delete(sid);
      inputRef.current?.focus();
    }
  }, [client, draft, loadingSession, sendingFor, sessionId]);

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
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const closeJobs = useCallback(() => setJobsOpen(false), []);
  const closeApprovals = useCallback(() => setApprovalsOpen(false), []);

  /**
   * 面板里就地审批。
   *
   * 不复用会话底部那张卡的 decide：那张卡会"乐观移除"，靠的是 reducer 里那份 approvals；
   * 面板里这份是独立的跨会话列表，直接重拉更简单，也不会两边状态打架。
   */
  const decideFromPanel = useCallback(
    async (approvalId: string, decision: "once" | "always" | "deny") => {
      try {
        await client.decideApproval(approvalId, decision);
      } catch (error) {
        dispatch({ type: "error", message: errorText(error) });
      }
      await refreshApprovals();
    },
    [client, refreshApprovals],
  );

  const revokeGrant = useCallback(
    async (fingerprint: string) => {
      try {
        await client.revokeGrant(fingerprint);
      } catch (error) {
        dispatch({ type: "error", message: errorText(error) });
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
    const fallbackSessionId = currentAgent.sessionId;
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
  }, [client, currentAgent, loadSession]);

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
    async (approvalId: string, decision: "once" | "always" | "deny") => {
      // 先乐观移除卡片：连点两次会变成两个请求，第二个必然 409
      dispatch({ type: "approval_decided", approvalId });
      try {
        await client.decideApproval(approvalId, decision);
      } catch (error) {
        dispatch({ type: "error", message: errorText(error) });
      }
    },
    [client],
  );

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar__left">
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
              if (currentAgent !== null) setBotFormTarget({ mode: "edit", agent: currentAgent });
            }}
            disabled={currentAgent === null}
            aria-label={currentAgent === null ? "Bot 设置" : `Bot 设置：${currentAgent.name}`}
            title="Bot 设置"
            data-testid="bot-edit"
          >
            <span data-testid="current-bot">
              {currentAgent ? `${currentAgent.emoji} ${currentAgent.name}` : ""}
            </span>
          </button>
          {/*
            「对话」入口放在 Bot 名字旁边：它回答的是"我在跟哪个同事聊哪件事"的后半截。
            按钮文本就是当前会话标题——不显示标题的话，用户打开面板之前根本不知道自己
            在哪个话题里，也想不到一个 Bot 可以有好几个对话。
          */}
          <button
            type="button"
            className="btn btn--ghost btn--sm topbar__sessions"
            onClick={() => setSessionsOpen(true)}
            disabled={currentAgent === null}
            title="切换对话"
            data-testid="open-sessions"
          >
            <span className="topbar__sessions-label">对话</span>
            <span className="topbar__sessions-title">{sessionTitle(currentSession)}</span>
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
            onClick={() => setJobsOpen(true)}
            data-testid="open-jobs"
          >
            后台任务
            {runningJobs > 0 ? (
              <span className="badge" data-testid="jobs-badge">
                {runningJobs}
              </span>
            ) : null}
          </button>
          <button
            className="btn btn--ghost btn--sm topbar__approvals"
            onClick={() => {
              setApprovalsOpen(true);
              // 打开时再拉一次：别让用户对着一个可能已经过期的数字
              void refreshApprovals();
            }}
            data-testid="open-approvals"
          >
            需要你
            {pending.length > 0 ? (
              <span className="badge" data-testid="approval-badge">
                {pending.length}
              </span>
            ) : null}
          </button>
          <button
            className="btn btn--ghost btn--sm"
            onClick={() => setSettingsOpen(true)}
            data-testid="open-settings"
          >
            设置
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar" aria-label="Bot 列表">
          <div className="sidebar__title">Bot</div>
          <ul className="bot-list" data-testid="bot-list">
            {agents.map((agent) => {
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
                      onClick={() => void selectAgent(agent)}
                      data-testid="bot-item"
                    >
                      <span className="bot-item__emoji" aria-hidden="true">
                        {agent.emoji}
                      </span>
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
            {agents.length === 0 ? (
              <li className="bot-list__empty">{conn === "online" ? "还没有 Bot，新建一个开始" : "正在载入…"}</li>
            ) : null}
          </ul>
          <div className="sidebar__footer">
            <button
              className="btn btn--ghost btn--sm sidebar__new"
              onClick={() => setBotFormTarget({ mode: "create" })}
              data-testid="bot-new"
            >
              + 新建 Bot
            </button>
            <button
              className="btn btn--ghost btn--sm sidebar__archived"
              onClick={() => {
                setArchivedOpen(true);
                // 打开时再拉一次：数字可能已经过期了
                void refreshArchived();
              }}
              data-testid="open-archived"
            >
              已归档（{archived.length}）
            </button>
          </div>
        </aside>

        <main className="main">
          <div className="chat" ref={scrollRef}>
            {state.messages.length === 0 ? (
              <div className="empty">
                {noBot ? (
                  <>
                    <p className="empty__title" data-testid="bot-empty">
                      现在没有可聊的 Bot
                    </p>
                    <p className="empty__hint">
                      点左下角「+ 新建 Bot」建一个；之前归档过的，可以在「已归档」里请回来。
                    </p>
                  </>
                ) : (
                  <>
                    <p className="empty__title">
                      {modelReady === false ? "先接上你自己的模型" : `跟「${currentAgent?.name ?? "HiBot"}」说点什么`}
                    </p>
                    <p className="empty__hint">
                      {modelReady === false
                        ? "点右上角「设置」，填上网关地址、模型名和 API Key。密钥只存在这台机器上。"
                        : "我可以读写文件、执行命令，动你电脑上的东西前会先问你"}
                    </p>
                  </>
                )}
              </div>
            ) : (
              <ul className="thread">
                {state.messages.map((m) => (
                  <MessageRow
                    key={m.id}
                    message={m}
                    streaming={state.streamingId === m.id}
                    botName={currentAgent?.name ?? "HiBot"}
                    // 群聊里按消息自己的作者署名；查不到（Bot 已归档）时给一个人话
                    author={
                      m.authorAgentId === null
                        ? null
                        : (agentById.get(m.authorAgentId) ?? { name: "已归档的同事", emoji: "👤" })
                    }
                  />
                ))}
              </ul>
            )}

            {/* role=alert：这条红字是流式/失败状态的变化，读屏用户不会自己"看到"它 */}
            {state.error ? (
              <div className="error" role="alert">
                {state.error}
              </div>
            ) : null}
          </div>

          {state.approvals.length > 0 ? (
            <div className="approvals" data-testid="approvals">
              {state.approvals.map((a) => (
                <ApprovalCard key={a.id} approval={a} onDecide={decide} />
              ))}
            </div>
          ) : null}

          <footer className="composer">
            <textarea
              ref={inputRef}
              className="composer__input"
              value={draft}
              // 没有会话时禁用：点了"新对话"到会话建好之间，回车不该把消息发到上一个对话
              disabled={sessionId === null || loadingSession}
              placeholder={
                sessionId === null
                  ? "正在准备对话…"
                  : loadingSession
                    ? "正在读取这段对话…"
                    : "发消息…（Enter 发送，Shift+Enter 换行）"
              }
              // placeholder 不算标签：读屏只会念"编辑框"，用户得自己试出来这是发消息的地方
              aria-label="消息内容"
              rows={1}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                // 中文/日文输入法组词时的回车是"确认候选"，不是"发送"。
                // 不拦这一下，拼音打到一半按回车就把半截句子发出去了。
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              data-testid="composer"
            />
            {sending ? (
              <button className="btn btn--ghost" onClick={() => void stop()} data-testid="stop">
                停止
              </button>
            ) : (
              <button
                className="btn"
                onClick={() => void send()}
                disabled={!draft.trim() || sessionId === null || loadingSession}
                data-testid="send"
              >
                发送
              </button>
            )}
          </footer>
        </main>
      </div>

      {approvalsOpen ? (
        <ApprovalsPanel
          client={client}
          pending={pending}
          grants={grants}
          onClose={closeApprovals}
          onDecide={(id, decision) => void decideFromPanel(id, decision)}
          onRevoke={(fingerprint) => void revokeGrant(fingerprint)}
        />
      ) : null}

      {jobsOpen ? (
        <JobsPanel
          client={client}
          jobs={jobs}
          stopping={stoppingJobs}
          onClose={closeJobs}
          onStop={(id) => {
            setStoppingJobs((prev) => new Set(prev).add(id));
            void client.killJob(id).catch(() => {
              // 停止失败（任务刚好自己结束了也算）：交给下一轮列表把状态纠正过来
              setStoppingJobs((prev) => {
                const next = new Set(prev);
                next.delete(id);
                return next;
              });
            });
          }}
        />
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
        <ArchivedPanel agents={archived} onClose={closeArchived} onRestore={restoreBot} />
      ) : null}

      {/* 没有选中 Bot 时不开：面板列的是"这个 Bot 的对话"，空着会让用户以为一个都没有 */}
      {sessionsOpen && currentAgent !== null ? (
        <SessionsPanel
          client={client}
          agent={currentAgent}
          agents={agents}
          currentSessionId={sessionId}
          onClose={closeSessions}
          onSelect={switchSession}
          onNew={newSession}
          onNewGroup={() => {
            setSessionsOpen(false);
            setGroupOpen(true);
          }}
          onLoaded={syncSessionTitle}
          onSearchHit={openSearchHit}
          onDeleted={forgetSession}
        />
      ) : null}

      {groupOpen && currentAgent !== null ? (
        <GroupCreateModal
          agents={agents}
          currentAgent={currentAgent}
          onClose={() => setGroupOpen(false)}
          onCreate={createGroup}
        />
      ) : null}

      {settingsOpen ? (
        <SettingsPanel
          client={client}
          onClose={closeSettings}
          onSaved={() => {
            void client
              .getModelSettings()
              .then((s) => setModelReady(s.configured))
              .catch(() => {});
          }}
        />
      ) : null}

      {botFormTarget ? (
        <BotFormModal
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
      ) : null}
    </div>
  );
}

function MessageRow({
  message,
  streaming,
  botName,
  author,
}: {
  message: MessageView;
  streaming: boolean;
  /** 兜底名字：消息没记作者（旧数据/单聊）时用它 */
  botName: string;
  /** 群聊里这条消息的作者；单聊为 null */
  author: { name: string; emoji: string } | null;
}): React.JSX.Element {
  const isUser = message.role === "user";
  const text = messageText(message);
  const reasoning = messageReasoning(message);
  // 群聊里同一个回复区里坐着几个人，不署名用户只能靠语气猜是谁
  const authorLabel = author === null ? botName : `${author.emoji} ${author.name}`;

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`}>
      <div className="msg__role">{isUser ? "你" : authorLabel}</div>
      {reasoning ? <div className="msg__reasoning">{reasoning}</div> : null}

      {/* 按片段顺序渲染：文本、工具卡交替出现时顺序才对 */}
      {message.parts.map((part) => {
        if (part.kind === "tool_call") {
          const card = parseToolCard(part.content);
          return card ? <ToolCardView key={part.id} card={card} /> : null;
        }
        if (part.kind === "text") {
          return (
            <div key={part.id} className="msg__text" data-testid={isUser ? "user-text" : "bot-text"}>
              {part.content}
            </div>
          );
        }
        return null;
      })}

      {streaming && text.length === 0 ? <span className="caret" aria-hidden="true" /> : null}
      {streaming && text.length > 0 ? <span className="caret" aria-hidden="true" /> : null}
    </li>
  );
}

const STATUS_LABEL: Record<ToolCard["status"], string> = {
  running: "运行中",
  ok: "完成",
  error: "失败",
  denied: "已拒绝",
};

function ToolCardView({ card }: { card: ToolCard }): React.JSX.Element {
  return (
    <div className={`tool tool--${card.status}`} data-testid="tool-card">
      <div className="tool__head">
        <code className="tool__name">{card.toolName}</code>
        <span className="tool__status">{STATUS_LABEL[card.status]}</span>
      </div>
      {card.argsPreview ? <pre className="tool__args">{humanArgs(card.argsPreview)}</pre> : null}
      {card.summary ? <div className="tool__summary">{card.summary}</div> : null}
    </div>
  );
}

/** 归档按钮的图标。左栏 220px 放不下「归档」两个字，所以图标 + aria-label 承担语义。 */
function ArchiveIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M2.5 4.5h11M4 4.5v7.5h8V4.5M6.5 7.5h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 会话行的三个行内操作图标。
 *
 * 一行里还要放标题和时间，480px 的面板塞不下"重命名/导出/删除"六个字；
 * 图标保留 24px 的可点区，语义交给 aria-label 和 title——和左栏归档按钮同一套做法。
 */
function RenameIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M3 13h2.2l7-7-2.2-2.2-7 7V13zM11.4 3.4l1.2 1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ExportIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M8 2.5v7M5 6.8 8 9.8l3-3M3 13h10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TrashIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5 5 13h6l.5-8.5M6.8 7v3.6M9.2 7v3.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 审批卡。这是产品的"闸门"：没有它，工具就等于把用户的电脑交出去。
 * 三类不显示"总是允许"：递归删除、系统目录、密钥读取（grantScope 为 null）。
 */
function ApprovalCard({
  approval,
  onDecide,
}: {
  approval: ApprovalView;
  onDecide: (id: string, decision: "once" | "always" | "deny") => void;
}): React.JSX.Element {
  return (
    <div className="approval" data-testid="approval-card">
      <div className="approval__head">
        <span className="approval__dot" aria-hidden="true" />
        需要你确认
      </div>
      <div className="approval__desc">{approval.description}</div>
      <div className="approval__reason">{approval.reason}</div>
      {approval.argsPreview ? (
        <details className="approval__args">
          <summary>看看参数</summary>
          <pre>{approval.argsPreview}</pre>
        </details>
      ) : null}
      <div className="approval__actions">
        <button
          className="btn btn--ghost"
          data-testid="approval-deny"
          onClick={() => onDecide(approval.id, "deny")}
        >
          拒绝
        </button>
        <button
          className="btn btn--ghost"
          data-testid="approval-once"
          onClick={() => onDecide(approval.id, "once")}
        >
          允许这一次
        </button>
        {approval.grantScope ? (
          <button
            className="btn"
            data-testid="approval-always"
            onClick={() => onDecide(approval.id, "always")}
          >
            总是允许
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 模型接入设置。
 *
 * 宿主那三个接口只吐"配没配"和密钥尾号，所以面板里任何地方都不出现明文——
 * 包括输入框：打开就留空，敲进去的那一次保存完也立刻清掉。
 */
function SettingsPanel({
  client,
  onClose,
  onSaved,
}: {
  client: HibotClient;
  onClose: () => void;
  /** 保存成功后通知主界面刷新"配没配"，首屏引导要跟着变 */
  onSaved: () => void;
}): React.JSX.Element {
  // null = 还没拉到。空数组 = 一个网关都没有，两者不能混：还没拉到就说"没配过"是在说假话
  const [providers, setProviders] = useState<ProviderList | null>(null);
  // 在编辑哪一个网关；null = 正在新增。第一个网关保存后自动成为默认网关
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ModelFormValues & { name: string }>({
    name: "",
    baseURL: "",
    model: "",
    apiKey: "",
  });
  // undefined = 还没拉到配置，null = 宿主明确说没有密钥。合成一个值会让面板刚打开就说假话
  const [keyTail, setKeyTail] = useState<string | null | undefined>(undefined);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);
  // 校验每帧现算，但红字等用户动过手再出：一打开就满屏报错太凶
  const [dirty, setDirty] = useState(false);
  // 删网关不可撤销（密钥文件跟着删），所以点一下还得再问一次
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  /** 把某个网关填进表单。apiKey 永远留空：明文不回显，留空就是"不改" */
  const editProvider = useCallback((provider: ProviderSettings | null) => {
    setDirty(false);
    setConfirmDeleteId(null);
    setEditingId(provider?.id ?? null);
    setKeyTail(provider?.keyTail ?? null);
    setForm({
      name: provider?.name ?? "",
      baseURL: provider?.baseURL ?? "",
      model: provider?.model ?? "",
      apiKey: "",
    });
  }, []);

  const reloadProviders = useCallback(async (): Promise<ProviderList> => {
    const list = await client.listProviders();
    setProviders(list);
    return list;
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await client.listProviders();
        if (cancelled) return;
        setProviders(list);
        // 打开时选中默认网关：用户多半是来改它，而不是来新建的
        editProvider(list.providers.find((p) => p.isDefault) ?? list.providers[0] ?? null);
      } catch (error) {
        if (!cancelled) setStatus({ text: errorText(error), tone: "bad" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, editProvider]);

  const check = validateModelForm({ baseURL: form.baseURL, model: form.model, apiKey: form.apiKey });
  const errors: ModelFormErrors = check.ok ? {} : check.errors;
  // 名字不进 validateModelForm：那是"网关地址/模型名/密钥"那套老规则，名字是新字段
  const trimmedName = form.name.trim();
  const nameError =
    trimmedName === "" ? "给网关起个名字，方便在 Bot 设置里挑" : trimmedName.length > 40 ? "名字最多 40 字" : null;

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateModelForm({ baseURL: form.baseURL, model: form.model, apiKey: form.apiKey });
    if (!result.ok || trimmedName === "" || trimmedName.length > 40) {
      setDirty(true);
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const input: SaveProviderInput = {
        name: trimmedName,
        baseURL: result.payload.baseURL,
        model: result.payload.model,
        ...(result.payload.apiKey === undefined ? {} : { apiKey: result.payload.apiKey }),
      };
      const saved =
        editingId === null
          ? await client.createProvider(input)
          : await client.updateProvider(editingId, input);
      const list = await reloadProviders();
      // 用列表里那份填表单：它带着 isDefault 与最新的尾号，保存后不该还显示"新建"
      editProvider(list.providers.find((p) => p.id === saved.id) ?? saved);
      setStatus({ text: editingId === null ? "已添加网关" : "已保存", tone: "ok" });
      onSaved();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  // 测的是宿主里已保存的那份配置：还没保存的新网关没有 id，测出来会和眼前看到的不是一回事
  async function test(): Promise<void> {
    if (editingId === null) return;
    setBusy(true);
    try {
      const result = await client.testProvider(editingId);
      setStatus({ text: result.message, tone: result.ok ? "ok" : "bad" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /** 设默认：新 Bot、以及没单独挑网关的 Bot 都用它。不用再去每个 Bot 设置里改一遍 */
  async function makeDefault(providerId: string): Promise<void> {
    setBusy(true);
    try {
      setProviders(await client.setDefaultProvider(providerId));
      setStatus({ text: "已设为默认网关", tone: "ok" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  async function removeProvider(providerId: string): Promise<void> {
    setBusy(true);
    try {
      await client.removeProvider(providerId);
      const list = await reloadProviders();
      setConfirmDeleteId(null);
      // 删掉的正是表单里那个：切到默认网关，否则再点保存会把已删的网关写回来
      if (editingId === providerId) editProvider(list.providers.find((p) => p.isDefault) ?? list.providers[0] ?? null);
      setStatus({ text: "网关已删除", tone: "ok" });
      onSaved();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings" data-testid="settings-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--providers"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        data-testid="settings-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        {/* 网关多了以后内容会比一屏高：内容自己滚，动作条永远留在底部（否则会盖住最后一行） */}
        <div className="settings__scroll">
          <h2 className="settings__title" id="settings-title">
            模型设置
          </h2>
          <p className="settings__intro">
            可以接多个网关，每个 Bot 在「Bot 设置」里挑一个。密钥只存在这台机器上，界面只会回显尾号。
          </p>

          <div className="providers__head">
            <span className="settings__label">网关</span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => editProvider(null)}
              disabled={busy}
              data-testid="settings-provider-add"
            >
              + 新网关
            </button>
          </div>

          {providers === null ? (
            <p className="settings__hint">正在读取网关…</p>
          ) : providers.providers.length === 0 ? (
            <p className="settings__hint">还没有网关。填一个地址和密钥，第一个会自动成为默认网关。</p>
          ) : (
            <div className="providers" data-testid="settings-providers">
              {providers.providers.map((provider) => (
                <div className="provider-row" key={provider.id} data-testid="settings-provider">
                  <div className="provider-row__main">
                    <span className="provider-row__name">
                      {provider.name}
                      {provider.isDefault ? <span className="provider-row__badge">默认</span> : null}
                    </span>
                    {/* 行里只放"这个网关是谁、能不能用"：地址太长，塞进来会把尾号挤掉，放到悬停提示里 */}
                    <span className="provider-row__meta" title={provider.baseURL}>
                      {provider.model} · {provider.keyTail === null ? "未配置密钥" : `密钥 …${provider.keyTail}`}
                    </span>
                  </div>
                  <div className="provider-row__actions">
                    {provider.isDefault ? null : (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => void makeDefault(provider.id)}
                        disabled={busy}
                        data-testid="settings-provider-default"
                      >
                        设为默认
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => editProvider(provider)}
                      disabled={busy}
                      data-testid="settings-provider-edit"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => setConfirmDeleteId(provider.id)}
                      disabled={busy}
                      data-testid="settings-provider-delete"
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {confirmDeleteId === null ? null : (
            <div className="bot-confirm" role="alert" data-testid="settings-provider-delete-confirm">
              <span>
                删除「
                {providers?.providers.find((p) => p.id === confirmDeleteId)?.name ?? "这个网关"}
                」？用它的 Bot 会回到默认网关。
              </span>
              <span className="bot-confirm__actions">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setConfirmDeleteId(null)}
                  disabled={busy}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void removeProvider(confirmDeleteId)}
                  disabled={busy}
                  data-testid="settings-provider-delete-ok"
                >
                  删除
                </button>
              </span>
            </div>
          )}

          <p className="provider-form__title">
            {editingId === null ? "新增网关" : `编辑网关：${form.name || "未命名"}`}
          </p>

          <label className="settings__field">
            <span className="settings__label">名字</span>
            <input
              className="settings__input"
              maxLength={40}
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 公司网关、便宜模型"
              value={form.name}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, name: event.target.value }));
              }}
              data-testid="settings-provider-name"
            />
            {dirty && nameError !== null ? <span className="settings__error">{nameError}</span> : null}
          </label>

          <label className="settings__field">
            <span className="settings__label">网关地址</span>
            <input
              className="settings__input"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              placeholder="https://your-gateway.example.com/v1"
              value={form.baseURL}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, baseURL: event.target.value }));
              }}
              data-testid="settings-baseurl"
            />
            {dirty && errors.baseURL ? <span className="settings__error">{errors.baseURL}</span> : null}
          </label>

          <label className="settings__field">
            <span className="settings__label">模型名</span>
            <input
              className="settings__input"
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 deepseek-v3.2"
              value={form.model}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, model: event.target.value }));
              }}
              data-testid="settings-model"
            />
            {dirty && errors.model ? <span className="settings__error">{errors.model}</span> : null}
          </label>

          <label className="settings__field">
            <span className="settings__label">API Key</span>
            <input
              className="settings__input"
              type="password"
              spellCheck={false}
              autoComplete="new-password"
              placeholder="留空表示不修改"
              value={form.apiKey}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, apiKey: event.target.value }));
              }}
              data-testid="settings-apikey"
            />
            {keyTail === undefined ? null : (
              <span className="settings__hint" data-testid="settings-key">
                {keyLabel(keyTail)}
              </span>
            )}
          </label>

        </div>

        <div className="settings__actions">
          {/*
            状态行放进按钮这一排：它跟着操作走，又不会因为内容滚动而被盖住。
          */}
          <div
            className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
            data-testid="settings-status"
            role="status"
          >
            {status?.text ?? ""}
          </div>
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
          <button
            className="btn btn--ghost"
            onClick={() => void test()}
            disabled={!check.ok || busy || editingId === null}
            title={editingId === null ? "先保存这个网关，再测连接" : "用已保存的配置真发一次请求"}
            data-testid="settings-test"
          >
            测试连接
          </button>
          <button
            className="btn"
            onClick={() => void save()}
            disabled={!check.ok || busy || trimmedName === "" || nameError !== null}
            data-testid="settings-save"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 新建 / 编辑 Bot。
 *
 * 只做"名字 + 头像 + 档位 + 人格"这几件事：12 个 SVG 头像、上传裁剪、三走向导是 HIB-050a~e 的事。
 * 新建和编辑共用同一套字段与校验，差别只在标题、按钮文案和提交的接口——
 * 拆成两个弹层的话，字段迟早长歪。
 * 遮罩 + 面板 + Esc + 点遮罩关这套照搬设置面板——两个弹层长得像两个产品，用户要多想一遍。
 */
function BotFormModal({
  client,
  target,
  onClose,
  onSaved,
  onAgentUpdated,
}: {
  client: HibotClient;
  target: BotFormTarget;
  onClose: () => void;
  /** 保存成功后把最新 Bot 交给主界面：新建的追加并选中、编辑的替换列表项，弹层自己不再管列表 */
  onSaved: (agent: AgentSummary) => void;
  /**
   * 宿主那边的 Bot 变了、但弹层还要继续开着（人格回滚）：同步给主界面。
   * 不同步的话，用户关掉再打开会看到回滚前的人格，一按保存就把它写回去了。
   */
  onAgentUpdated: (agent: AgentSummary) => void;
}): React.JSX.Element {
  const editing = target.mode === "edit" ? target.agent : null;
  /** 打开时的值。判断"有没有没保存的修改"要和它比，不能复用 dirty——改头像/档位不会置位 */
  const initialForm = useMemo<BotFormValues>(
    () =>
      editing === null
        ? { name: "", emoji: BOT_EMOJIS[0], persona: "", tier: DEFAULT_BOT_TIER }
        : { name: editing.name, emoji: editing.emoji, persona: editing.persona, tier: editing.tier },
    [editing],
  );
  const [form, setForm] = useState<BotFormValues>(initialForm);
  // 一打开就满屏红字太凶：动过手才显示校验
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);
  // 关弹层前要确认的两种"会丢东西"：放弃草稿、被恢复覆盖
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<PersonaVersion | null>(null);
  // null = 还没拉到。空数组是"确实一版都没有"，两者不能混：拉到之前说"没有历史"是在说假话
  const [versions, setVersions] = useState<PersonaVersion[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  // 网关列表：null = 还没拉到。拉不到就不显示这一格，比摆一个空下拉更少误导
  const [providers, setProviders] = useState<ProviderList | null>(null);
  // 这个 Bot 用哪个网关；null = 跟随默认网关。不进 BotFormValues：那是"名字/头像/人格/档位"的校验域
  const [providerId, setProviderId] = useState<string | null>(editing?.providerId ?? null);
  // 覆盖网关的模型名；空 = 用网关自己的默认模型
  const [modelOverride, setModelOverride] = useState(editing?.model ?? "");
  const isDirty =
    form.name !== initialForm.name ||
    form.emoji !== initialForm.emoji ||
    form.persona !== initialForm.persona ||
    form.tier !== initialForm.tier ||
    providerId !== (editing?.providerId ?? null) ||
    modelOverride.trim() !== (editing?.model ?? "");

  /**
   * 关弹层前的闸门。
   *
   * 4000 字的人格改到一半按 Esc 或点遮罩就全没了；保存请求还在飞时关掉，
   * 失败提示会落在一个已卸载的弹层上，用户会以为保存成功。
   */
  const requestClose = useCallback(() => {
    if (busy) return;
    setPendingRestore(null);
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [busy, isDirty, onClose]);

  const dialogRef = useDialogFocus<HTMLFormElement>(requestClose);

  const check = validateBotForm(form);
  const errors = check.ok ? {} : check.errors;

  const loadVersions = useCallback(async () => {
    if (editing === null) return;
    try {
      setVersions(await client.listPersonaVersions(editing.id));
      setVersionsError(null);
    } catch (error) {
      setVersionsError(errorText(error));
    }
  }, [client, editing]);

  // 打开就拉一次：面板一出现历史就得是对的，而不是等用户去点一下才知道有没有
  useEffect(() => {
    void loadVersions();
  }, [loadVersions]);

  // 网关列表同样打开就拉：选网关是"这个同事用谁付钱"，不该先点开设置再回来
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await client.listProviders();
        if (!cancelled) setProviders(list);
      } catch {
        // 拉不到只是少一个选择器：其余字段照常能存，不打断用户
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateBotForm(form);
    if (!result.ok) {
      setDirty(true);
      return;
    }
    setBusy(true);
    try {
      // 编辑时人格清空也要发出去：PATCH 省略字段等于"不改"，用户删掉的那段就删不掉了
      // 网关与模型总是显式发：漏掉 providerId 等于"不改"，用户把它切回默认就切不回去了
      const placement = {
        providerId,
        model: modelOverride.trim() === "" ? null : modelOverride.trim(),
      };
      onSaved(
        editing === null
          ? await client.createAgent({
              ...result.payload,
              providerId,
              // 新建接口里 model 只能是字符串或省略："留空"就是省略，不是传 null
              ...(modelOverride.trim() === "" ? {} : { model: modelOverride.trim() }),
            })
          : await client.updateAgent(editing.id, {
              ...result.payload,
              persona: result.payload.persona ?? "",
              ...placement,
            }),
      );
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /**
   * 回滚到某一版人格。
   *
   * 宿主那边当场生效，所以表单要立刻变成那一版——否则用户接着点保存，会把旧人格又写回去。
   * 回滚本身不新增版本，但列表里那条「当前」标记要跟着挪，重拉一次最省心。
   */
  async function restore(version: PersonaVersion): Promise<void> {
    if (editing === null) return;
    // 恢复会当场覆盖草稿：先确认。每行一个的按钮，误点概率比"保存"还高
    if (isDirty) {
      setPendingRestore(version);
      return;
    }
    await applyRestore(version);
  }

  /** 真正落库的恢复。确认条点「恢复并覆盖」时直接走这里 */
  async function applyRestore(version: PersonaVersion): Promise<void> {
    if (editing === null) return;
    setRestoringId(version.id);
    try {
      const updated = await client.rollbackPersona(editing.id, version.id);
      setForm((f) => ({ ...f, persona: updated.persona }));
      onAgentUpdated(updated);
      setStatus({ text: "已恢复这一版人格", tone: "ok" });
      await loadVersions();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setRestoringId(null);
    }
  }

  // 历史时间走左栏同一套口径：用户刚在左栏见过「3 分钟前」，这里换成「14:03」他得换算一遍
  const now = Date.now();
  const submitLabel = editing === null ? "创建" : "保存";

  return (
    <div className="settings" data-testid="bot-backdrop" onClick={requestClose}>
      <form
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-title"
        data-testid="bot-form"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2 className="settings__title" id="bot-title">
          {editing === null ? "新建 Bot" : "Bot 设置"}
        </h2>
        <p className="settings__intro">
          {editing === null
            ? "给它一个名字和一句人格。人格会拼进系统提示，决定它怎么说话、负责什么。"
            : "改名、换头像、调档位，改完点保存。人格历史里能找回之前的设定。"}
        </p>

        <label className="settings__field">
          <span className="settings__label">名字</span>
          <input
            className="settings__input"
            autoFocus
            maxLength={40}
            spellCheck={false}
            autoComplete="off"
            placeholder="例如 小助、文案张、老周"
            value={form.name}
            onChange={(event) => {
              setDirty(true);
              setForm((f) => ({ ...f, name: event.target.value }));
            }}
            data-testid="bot-name"
          />
          {dirty && errors.name ? <span className="settings__error">{errors.name}</span> : null}
        </label>

        <div className="settings__field">
          <span className="settings__label" id="bot-emoji-label">
            头像
          </span>
          <div className="bot-emoji" role="group" aria-labelledby="bot-emoji-label" data-testid="bot-emoji">
            {BOT_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className={`bot-emoji__option${form.emoji === emoji ? " bot-emoji__option--active" : ""}`}
                aria-pressed={form.emoji === emoji}
                aria-label={`头像 ${emoji}`}
                onClick={() => setForm((f) => ({ ...f, emoji }))}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>

        <div className="settings__field">
          <span className="settings__label" id="bot-tier-label">
            权限档位
          </span>
          {/* 三选一而不是下拉：这一格是授权决定，三个选项摆开才看得见代价 */}
          <div className="bot-tier" role="group" aria-labelledby="bot-tier-label" data-testid="bot-tier">
            {BOT_TIER_OPTIONS.map((option) => {
              const active = form.tier === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  className={`bot-tier__option${active ? " bot-tier__option--active" : ""}`}
                  aria-pressed={active}
                  onClick={() => setForm((f) => ({ ...f, tier: option.value }))}
                  data-testid={`bot-tier-${option.value}`}
                >
                  <span className="bot-tier__label">{option.label}</span>
                  <span className="bot-tier__hint">{option.hint}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 网关：多网关之后"这个同事用谁的钱"是它身份的一部分，和档位一样该在这儿选 */}
        {providers === null || providers.providers.length === 0 ? null : (
          <label className="settings__field">
            <span className="settings__label">网关</span>
            <select
              className="settings__input"
              value={providerId ?? ""}
              onChange={(event) => {
                setDirty(true);
                setProviderId(event.target.value === "" ? null : event.target.value);
              }}
              data-testid="bot-provider"
            >
              <option value="">跟随默认网关</option>
              {providers.providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {`${provider.name}（${provider.model}）${provider.isDefault ? " · 默认" : ""}`}
                </option>
              ))}
            </select>
            <span className="settings__hint">
              换网关就是换"谁付钱、谁算"。一个网关不够用时，到「模型设置」里再加一个。
            </span>
          </label>
        )}

        <label className="settings__field">
          <span className="settings__label">模型名（可留空）</span>
          <input
            className="settings__input"
            maxLength={200}
            spellCheck={false}
            autoComplete="off"
            placeholder="留空 = 用网关默认的那个；填了就只用这个模型"
            value={modelOverride}
            onChange={(event) => {
              setDirty(true);
              setModelOverride(event.target.value);
            }}
            data-testid="bot-model"
          />
        </label>

        <div className="settings__field">
          <label className="settings__label" htmlFor="bot-persona">
            人格
          </label>
          <div className="bot-templates">
            {PERSONA_TEMPLATES.map((t) => (
              <button
                key={t.label}
                type="button"
                className="btn btn--ghost btn--sm"
                // 模板只是起点：填进去之后还能接着改，所以直接覆盖 textarea 的值
                onClick={() => setForm((f) => ({ ...f, persona: t.text }))}
                data-testid="bot-template"
              >
                {t.label}
              </button>
            ))}
          </div>
          <textarea
            id="bot-persona"
            className="settings__input settings__textarea"
            rows={4}
            placeholder="它该怎么说话、负责什么。例如：先给结论再给理由；改代码前先读现有实现；查不到就直说不知道。"
            value={form.persona}
            onChange={(event) => {
              setDirty(true);
              setForm((f) => ({ ...f, persona: event.target.value }));
            }}
            data-testid="bot-persona"
          />
          {dirty && errors.persona ? <span className="settings__error">{errors.persona}</span> : null}
        </div>

        {/* 人格历史只在编辑时给：新建时还没保存过一版，摆一个空列表只会让人以为功能坏了 */}
        {editing === null ? null : (
          <div className="settings__field" data-testid="persona-history">
            <span className="settings__label">人格历史</span>
            {versionsError === null ? null : (
              <div className="settings__status settings__status--bad" role="alert">
                {versionsError}
              </div>
            )}
            {versions === null ? (
              <p className="panel__empty">正在读取历史…</p>
            ) : versions.length === 0 ? (
              <p className="panel__empty">还没有可回滚的版本。改一次人格并保存，这里就会出现旧的那一版。</p>
            ) : (
              <ul className="persona-history">
                {versions.map((version) => {
                  // 与表单里的人格一致就算"现在用的这一版"：回滚后表单会变成那一版，标记跟着挪
                  const current = version.persona === form.persona;
                  return (
                    <li className="persona-version" data-testid="persona-version" key={version.id}>
                      <span className="persona-version__time">{formatLastActive(version.createdAt, now)}</span>
                      <span className="persona-version__text">{personaSummary(version.persona)}</span>
                      {current ? <span className="persona-version__current">当前</span> : null}
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => void restore(version)}
                        disabled={restoringId !== null}
                        data-testid="persona-restore"
                      >
                        {restoringId === version.id ? "恢复中…" : "恢复"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        <div
          className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
          data-testid="bot-status"
          role="status"
        >
          {status?.text ?? ""}
        </div>

        {confirmDiscard || pendingRestore !== null ? (
          <div className="bot-confirm" role="alert" data-testid="bot-confirm-discard">
            <span>
              {pendingRestore === null
                ? "还有没保存的修改，关掉就没了。"
                : "恢复这一版会覆盖你当前没保存的修改。"}
            </span>
            <span className="bot-confirm__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => {
                  setConfirmDiscard(false);
                  setPendingRestore(null);
                }}
                data-testid="bot-confirm-cancel"
              >
                继续编辑
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => {
                  const version = pendingRestore;
                  setConfirmDiscard(false);
                  setPendingRestore(null);
                  if (version === null) onClose();
                  else void applyRestore(version);
                }}
                data-testid="bot-confirm-ok"
              >
                {pendingRestore === null ? "放弃修改" : "恢复并覆盖"}
              </button>
            </span>
          </div>
        ) : null}

        <div className="settings__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={requestClose}
            disabled={busy}
            data-testid="bot-cancel"
          >
            取消
          </button>
          <button type="submit" className="btn" disabled={!check.ok || busy} data-testid="bot-save">
            {busy ? `${submitLabel}中…` : submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * 归档确认层。
 *
 * 不做"点一下就消失"：归档会让一个 Bot 从眼前消失，误触的代价是"我的 Bot 去哪了"。
 * 所以文案里必须写清记录还在、能恢复——用户会把它当成删除。
 */
function ArchiveConfirm({
  agent,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  agent: AgentSummary;
  busy: boolean;
  /** 宿主拒绝时的人话（比如默认 Bot 不能归档）。留在弹层里，别甩到对话区 */
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onCancel);

  return (
    <div className="settings" data-testid="archive-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="archive-title"
        data-testid="archive-confirm"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="archive-title">
          归档「{agent.emoji} {agent.name}」？
        </h2>
        <p className="settings__intro">它从左栏收起来，聊天记录保留，可在已归档里恢复。归档不是删除。</p>
        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="archive-error">
            {error}
          </div>
        )}
        <div className="settings__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={onCancel}
            disabled={busy}
            data-testid="archive-confirm-cancel"
          >
            取消
          </button>
          <button
            type="button"
            className="btn"
            onClick={onConfirm}
            disabled={busy}
            data-testid="archive-confirm-ok"
          >
            {busy ? "归档中…" : "归档"}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 「已归档」弹层。
 *
 * 归档是软删，所以这里不是回收站：不提供"永久删除"，只有"请回来"。
 * 名字撞车时宿主会回 409，把那句话原样显示出来——要不要改名只有用户知道。
 */
function ArchivedPanel({
  agents,
  onClose,
  onRestore,
}: {
  agents: AgentSummary[];
  onClose: () => void;
  /** 成功返回 null，失败返回给用户看的人话；错误留在面板里而不是全局 toast */
  onRestore: (agentId: string) => Promise<string | null>;
}): React.JSX.Element {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const now = Date.now();

  async function restore(agentId: string): Promise<void> {
    setBusyId(agentId);
    const failure = await onRestore(agentId);
    setBusyId(null);
    // 成功就把面板收掉：左栏已经能看到它回来了，面板再压在上面只是挡路
    if (failure === null) onClose();
    else setError(failure);
  }

  return (
    <div className="settings" data-testid="archived-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--archived"
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-title"
        data-testid="archived-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="archived-title">
          已归档
        </h2>
        <p className="settings__intro">归档只是收起来，聊天记录一条没少。恢复之后接着聊。</p>

        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="archived-error">
            {error}
          </div>
        )}

        {agents.length === 0 ? (
          <p className="panel__empty">还没有归档的 Bot。归档后它的聊天记录会留着，随时能请回来。</p>
        ) : (
          <ul className="panel__list">
            {agents.map((agent) => (
              <li className="archived" data-testid="archived-item" key={agent.id}>
                <span className="archived__emoji" aria-hidden="true">
                  {agent.emoji}
                </span>
                <span className="archived__name">{agent.name}</span>
                <span className="archived__meta">{formatArchivedAt(agent.archivedAt ?? null, now)}</span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void restore(agent.id)}
                  disabled={busyId === agent.id}
                  data-testid="archived-restore"
                >
                  {busyId === agent.id ? "恢复中…" : "恢复"}
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 「对话」面板：当前 Bot 的所有会话，新的在上面（宿主已按 updatedAt 倒序返回）。
 *
 * 存在的原因：一个 Bot 会有很多话题（写周报、查日志、聊需求）。之前每个 Bot 只能有一个会话，
 * 想换话题就只能换 Bot，旧话题也找不回来。每次打开都重拉：宿主那边可能刚给会话起了标题，
 * 缓存一份只会显示旧标题。
 */
function SessionsPanel({
  client,
  agent,
  agents,
  currentSessionId,
  onClose,
  onSelect,
  onNew,
  onNewGroup,
  onLoaded,
  onSearchHit,
  onDeleted,
}: {
  client: HibotClient;
  agent: AgentSummary;
  /** 全部 Bot：群聊行要显示人数，搜索命中要写清是哪位同事说的 */
  agents: AgentSummary[];
  currentSessionId: string | null;
  onClose: () => void;
  onSelect: (session: SessionSummary) => void;
  /** 新建对话。成功返回 null（面板自己收起来），失败返回给用户看的人话 */
  onNew: () => Promise<string | null>;
  /** 打开「新建群聊」弹层（面板先关掉，两个弹层叠着没人受得了） */
  onNewGroup: () => void;
  /** 列表拉到了：顶栏标题要靠它校正——按 agent.sessionId 恢复的会话本地手里没有对象 */
  onLoaded: (sessions: SessionSummary[]) => void;
  /** 点了搜索命中：关面板并跳到那条消息所在的会话，换会话与顶栏标题由 App 负责 */
  onSearchHit: (hit: SearchHit) => void;
  /** 删掉了一个会话。删的是当前会话时，App 负责换到下一个（或新建一个） */
  onDeleted: (sessionId: string) => Promise<void>;
}): React.JSX.Element {
  // null = 还没拉到。空数组是"确实一个都没有"，两者不能混：拉到之前说"还没有对话"是在说假话
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 搜索词与结果。hits 为 null = 还没出结果，空数组 = 确实没找到：两者不能混，
  // 搜索中的那一瞬写「没找到」是在说假话
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  // 行内改名的目标与草稿。同一时刻只改一行：两行同时开输入框，用户分不清哪个回车会提交
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  // 删除确认条的目标。删会话会让聊天记录从列表里消失，点一下按钮还得再问一次
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  // 一次性的操作结果（已导出 / 失败原因）。用户取消保存不是错误，不进这里
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  // 搜索请求序号：新查询一出现就作废在飞的旧请求，旧结果不许覆盖新结果
  const searchSeqRef = useRef(0);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  /** 重拉列表并把最新一份交给 App 校正顶栏标题。改名/删除之后都走它 */
  const reload = useCallback(async (): Promise<void> => {
    const rows = await client.listSessions(agent.id);
    setSessions(rows);
    onLoaded(rows);
  }, [agent.id, client, onLoaded]);

  useEffect(() => {
    void reload().catch((err: unknown) => setError(errorText(err)));
  }, [reload]);

  const trimmedQuery = query.trim();
  const searchActive = trimmedQuery !== "";

  useEffect(() => {
    // 一有输入就换号，而不是等请求发出去才换：防抖这 200ms 里旧请求正好回来时，
    // cleanup 已经清掉了定时器，但清不掉已经飞出去的响应，只有序号能挡住它。
    const seq = (searchSeqRef.current += 1);
    if (trimmedQuery === "") {
      setHits(null);
      setSearchError(null);
      setSearching(false);
      return;
    }
    setHits(null);
    setSearchError(null);
    setSearching(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const rows = await client.searchMessages(trimmedQuery, agent.id);
          if (seq !== searchSeqRef.current) return;
          setHits(rows);
        } catch (err) {
          if (seq !== searchSeqRef.current) return;
          setSearchError(errorText(err));
          setHits([]);
        } finally {
          if (seq === searchSeqRef.current) setSearching(false);
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [agent.id, client, trimmedQuery]);

  async function create(): Promise<void> {
    setBusy(true);
    setNotice(null);
    const failure = await onNew();
    setBusy(false);
    // 成功就把面板收掉：对话区已经换了新会话，面板再压在上面只是挡路
    if (failure === null) onClose();
    else setError(failure);
  }

  function startRename(session: SessionSummary): void {
    setEditingId(session.id);
    setConfirmDeleteId(null);
    setNotice(null);
    // 未命名会话给空串而不是「新对话」：那是显示兜底，不是真标题，
    // 让用户先把三个兜底字删掉再打自己的，纯属添乱
    setTitleDraft(session.title ?? "");
  }

  function cancelRename(): void {
    setEditingId(null);
    setTitleDraft("");
  }

  async function commitRename(sessionId: string): Promise<void> {
    const title = titleDraft.trim();
    // 空标题不提交：宿主会拒，界面也不必为一次注定失败的请求闪一下
    if (title === "") return;
    cancelRename();
    try {
      await client.renameSession(sessionId, title);
      // 重拉而不是本地改标题：宿主的 PATCH 可能同时动 updatedAt，本地拼一份会和排序对不上
      await reload();
    } catch (err) {
      setNotice({ text: errorText(err), tone: "bad" });
    }
  }

  async function confirmDelete(): Promise<void> {
    if (confirmDeleteId === null) return;
    const sessionId = confirmDeleteId;
    setDeleting(true);
    try {
      await client.deleteSession(sessionId);
      setConfirmDeleteId(null);
      // 命中列表里可能还有被删会话的片段：删完退回会话列表，别让人点进一个不存在的会话
      setQuery("");
      await onDeleted(sessionId);
      await reload();
    } catch (err) {
      setNotice({ text: errorText(err), tone: "bad" });
    } finally {
      setDeleting(false);
    }
  }

  async function handleExport(session: SessionSummary): Promise<void> {
    setExportingId(session.id);
    setNotice(null);
    try {
      const content = await client.exportSession(session.id);
      const result = await window.hibot.saveTextFile({
        defaultName: exportFileName(session.title),
        content,
      });
      // saved=false 是用户在系统保存框里点了取消，不是错误：不提示、不报红，下次还能再点
      setNotice(result.saved ? { text: "已导出", tone: "ok" } : null);
    } catch (err) {
      setNotice({ text: errorText(err), tone: "bad" });
    } finally {
      setExportingId(null);
    }
  }

  // 时间只按打开面板这一刻算：列表不会在这里实时走动，没必要每来一个 token 重算一遍
  const now = Date.now();
  const agentNames = new Map(agents.map((a) => [a.id, a.name]));

  // ── 群成员 ────────────────────────────────────────────────
  // 加人/退群只在群聊里出现：单聊下面挂一排"群成员"会让一对一显得很奇怪
  const [memberBusy, setMemberBusy] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const currentGroup =
    sessions?.find((s) => s.id === currentSessionId && s.participants.length > 1) ?? null;
  const addable =
    currentGroup === null ? [] : agents.filter((a) => !currentGroup.participants.includes(a.id));

  /**
   * 自动群名里写着成员名单，成员一变它就过时了（顶栏写"群聊 · 小周、HiBot"，徽标却是 3）。
   *
   * 只改自动生成的那种（以「群聊」开头）：用户自己起的名字是他们的话，不该被系统改写。
   * 改名失败不算加人失败——人已经进群了，名字下次还能改。
   */
  async function refreshGroupTitle(session: SessionSummary): Promise<SessionSummary> {
    if (session.title === null || !session.title.startsWith("群聊")) return session;
    const names = session.participants
      .map((id) => agentById.get(id)?.name)
      .filter((name): name is string => name !== undefined);
    if (names.length === 0) return session;
    const title = Array.from(`群聊 · ${names.join("、")}`).slice(0, 100).join("");
    if (title === session.title) return session;
    try {
      return await client.renameSession(session.id, title);
    } catch {
      return session;
    }
  }

  /** 加人/退群共用：替换列表里那一行，并让 App 顶栏的群徽标跟着变 */
  function applyMemberChange(updated: SessionSummary): void {
    setSessions((rows) => rows?.map((s) => (s.id === updated.id ? updated : s)) ?? rows);
    onLoaded([updated]);
  }

  async function addMember(agentId: string): Promise<void> {
    if (currentGroup === null || agentId === "") return;
    setMemberBusy(true);
    setMemberError(null);
    try {
      const updated = await refreshGroupTitle(await client.addParticipant(currentGroup.id, agentId));
      applyMemberChange(updated);
      setNotice({ text: `已把 ${agentById.get(agentId)?.name ?? "这位同事"} 拉进群`, tone: "ok" });
    } catch (err) {
      setMemberError(errorText(err));
    } finally {
      setMemberBusy(false);
    }
  }

  async function removeMember(agentId: string): Promise<void> {
    if (currentGroup === null) return;
    setMemberBusy(true);
    setMemberError(null);
    try {
      const updated = await refreshGroupTitle(await client.removeParticipant(currentGroup.id, agentId));
      applyMemberChange(updated);
      setNotice({ text: `已请 ${agentById.get(agentId)?.name ?? "这位同事"} 退群`, tone: "ok" });
    } catch (err) {
      setMemberError(errorText(err));
    } finally {
      setMemberBusy(false);
    }
  }
  /** 确认条要写出删的是哪个对话的标题；列表还没拉到时退回一句通用文案 */
  const deletingSession = sessions?.find((s) => s.id === confirmDeleteId) ?? null;

  return (
    <div className="settings" data-testid="sessions-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--sessions"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sessions-title"
        data-testid="sessions-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="sessions-title">
          对话
        </h2>
        <p className="settings__intro">
          一个话题一个对话。换话题就新开一个，聊过的都在这儿，切回去接着聊。
        </p>

        <div className="sessions__head">
          <input
            className="settings__input sessions__search"
            type="search"
            value={query}
            placeholder="搜这个 Bot 说过的话"
            aria-label="搜这个 Bot 说过的话"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            data-testid="session-search"
          />
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => void create()}
            disabled={busy}
            data-testid="session-new"
          >
            {busy ? "新建中…" : "+ 新建对话"}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={onNewGroup}
            disabled={agents.length < 2}
            title={agents.length < 2 ? "至少要有两个 Bot 才能组群聊" : "建一个多人群聊"}
            data-testid="session-new-group"
          >
            + 新建群聊
          </button>
        </div>

        {currentGroup === null ? null : (
          <div className="group-manage" data-testid="group-members">
            <div className="group-manage__row">
              <span className="group-manage__label">群成员</span>
              {currentGroup.participants.map((pid) => {
                const member = agentById.get(pid);
                const primary = pid === currentGroup.agentId;
                return (
                  <span className="group-chip" key={pid} data-testid="group-member-chip">
                    <span className="group-chip__name">
                      {member === undefined ? "已归档的同事" : `${member.emoji} ${member.name}`}
                    </span>
                    {primary ? (
                      <span className="group-chip__tag" title="主 Bot：这个对话属于它">
                        主
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="group-chip__remove"
                        aria-label={`请 ${member?.name ?? "这位同事"} 退群`}
                        title="请它退群"
                        disabled={memberBusy}
                        onClick={() => void removeMember(pid)}
                        data-testid="group-member-remove"
                      >
                        ✕
                      </button>
                    )}
                  </span>
                );
              })}
              {addable.length === 0 ? null : (
                <select
                  className="settings__input group-manage__add"
                  value=""
                  disabled={memberBusy}
                  aria-label="加一位同事进群"
                  data-testid="group-member-add"
                  onChange={(event) => void addMember(event.target.value)}
                >
                  <option value="">+ 加人</option>
                  {addable.map((a) => (
                    <option key={a.id} value={a.id}>{`${a.emoji} ${a.name}`}</option>
                  ))}
                </select>
              )}
            </div>
            <p className="group-manage__hint">
              发消息时 <code>@名字</code> 只叫某一位；不点名就是大家依次回。
            </p>
            {memberError === null ? null : (
              <div
                className="settings__status settings__status--bad"
                role="alert"
                data-testid="group-member-error"
              >
                {memberError}
              </div>
            )}
          </div>
        )}

        {notice === null ? null : (
          <div
            className={`settings__status settings__status--${notice.tone}`}
            role={notice.tone === "bad" ? "alert" : "status"}
            data-testid="sessions-notice"
          >
            {notice.text}
          </div>
        )}

        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="sessions-error">
            {error}
          </div>
        )}

        {confirmDeleteId === null ? null : (
          <div className="bot-confirm" role="alert" data-testid="session-delete-confirm">
            <span>
              删除「{deletingSession === null ? "这个对话" : sessionTitle(deletingSession)}」？
              删除后这个对话的聊天记录不再显示。
            </span>
            <span className="bot-confirm__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setConfirmDeleteId(null)}
                disabled={deleting}
                data-testid="session-delete-cancel"
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void confirmDelete()}
                disabled={deleting}
                data-testid="session-delete-ok"
              >
                {deleting ? "删除中…" : "删除"}
              </button>
            </span>
          </div>
        )}

        {searchActive ? (
          searchError !== null ? (
            <div className="settings__status settings__status--bad" role="alert" data-testid="search-error">
              {searchError}
            </div>
          ) : hits === null ? (
            <p className="panel__empty">{searching ? "正在搜索…" : "输入关键词，搜它说过的话"}</p>
          ) : hits.length === 0 ? (
            <p className="panel__empty" data-testid="search-empty">
              没找到。换个词试试——只搜这个 Bot 说过的内容。
            </p>
          ) : (
            <ul className="panel__list">
              {hits.map((hit) => (
                <li key={hit.messageId}>
                  <button
                    type="button"
                    className="search-hit"
                    onClick={() => onSearchHit(hit)}
                    data-testid="search-hit"
                  >
                    <span className="search-hit__snippet">{hit.snippet}</span>
                    <span className="search-hit__meta">
                      <span className="search-hit__title">{sessionTitle(hit)}</span>
                      <span className="search-hit__role">
                        {hit.role === "user"
                          ? "你"
                          : hit.role === "assistant"
                            ? (hit.authorAgentId === null
                                ? agent.name
                                : (agentNames.get(hit.authorAgentId) ?? "已归档的同事"))
                            : "系统"}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : sessions === null ? (
          <p className="panel__empty">正在读取对话…</p>
        ) : sessions.length === 0 ? (
          <p className="panel__empty">还没有对话。点上面的「新建对话」开一个。</p>
        ) : (
          <ul className="panel__list">
            {sessions.map((session) => {
              const active = session.id === currentSessionId;
              if (editingId === session.id) {
                return (
                  <li key={session.id} className="session-item" data-testid="session-item">
                    <input
                      className="session-title-input"
                      value={titleDraft}
                      autoFocus
                      maxLength={100}
                      aria-label="对话标题"
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(event) => setTitleDraft(event.target.value)}
                      onBlur={cancelRename}
                      onKeyDown={(event) => {
                        // 中文输入法组词时的回车是"选候选"，不是提交
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void commitRename(session.id);
                        } else if (event.key === "Escape") {
                          // 必须拦住冒泡：面板自己挂着 Esc 关闭，否则"取消改名"会连面板一起关掉
                          event.stopPropagation();
                          cancelRename();
                        }
                      }}
                      data-testid="session-title-input"
                    />
                  </li>
                );
              }
              return (
                <li key={session.id}>
                  {/*
                    行内三个操作按钮只能和主按钮并列，不能塞进主按钮里（按钮不能嵌套按钮）。
                    主按钮吃掉剩余宽度，点行中间仍然是把这一行切过去——这是原来整行一个大按钮的手感。
                  */}
                  <div className={`session-item${active ? " session-item--current" : ""}`} data-testid="session-item">
                    <button
                      type="button"
                      className="session-row__main"
                      aria-current={active ? "true" : undefined}
                      onClick={() => onSelect(session)}
                    >
                      <span className="session-row__title">{sessionTitle(session)}</span>
                      {session.participants.length > 1 ? (
                        <span
                          className="session-row__group"
                          title={`群聊：${session.participants
                            .map((id) => agentNames.get(id))
                            .filter((name): name is string => name !== undefined)
                            .join("、")}`}
                          data-testid="session-group"
                        >
                          👥 {session.participants.length}
                        </span>
                      ) : null}
                      {active ? (
                        <span className="session-row__now" data-testid="session-current">
                          当前
                        </span>
                      ) : null}
                      <span className="session-row__meta">{formatLastActive(session.updatedAt, now)}</span>
                    </button>
                    <span className="session-row__actions">
                      <button
                        type="button"
                        className="session-action"
                        onClick={() => startRename(session)}
                        title="重命名"
                        aria-label={`重命名「${sessionTitle(session)}」`}
                        data-testid="session-rename"
                      >
                        <RenameIcon />
                      </button>
                      <button
                        type="button"
                        className="session-action"
                        onClick={() => void handleExport(session)}
                        disabled={exportingId !== null}
                        title="导出为 Markdown"
                        aria-label={`导出「${sessionTitle(session)}」`}
                        data-testid="session-export"
                      >
                        <ExportIcon />
                      </button>
                      <button
                        type="button"
                        className="session-action session-action--danger"
                        onClick={() => {
                          setEditingId(null);
                          setNotice(null);
                          setConfirmDeleteId(session.id);
                        }}
                        title="删除"
                        aria-label={`删除「${sessionTitle(session)}」`}
                        data-testid="session-delete"
                      >
                        <TrashIcon />
                      </button>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
/**
 * 新建群聊。
 *
 * 群聊是"一队同事在一个话题里"：你发一句话，参与者依次各自回。
 * 一个人不叫群聊，所以至少要再选一位；只剩一个 Bot 时按钮直接禁用，
 * 不给用户一个点完才告诉他"不行"的按钮。
 */
function GroupCreateModal({
  agents,
  currentAgent,
  onClose,
  onCreate,
}: {
  agents: AgentSummary[];
  currentAgent: AgentSummary;
  onClose: () => void;
  /** 参与者（不含主 Bot）与群名。失败会抛，弹层负责显示人话 */
  onCreate: (participantIds: string[], title: string) => Promise<void>;
}): React.JSX.Element {
  const [selected, setSelected] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(() => {
    if (!busy) onClose();
  });
  // 主 Bot 不进候选：它一定在群里，多一个勾选框只会让人以为可以不选自己
  const candidates = agents.filter((a) => a.id !== currentAgent.id);
  const chosen = [currentAgent, ...candidates.filter((a) => selected.includes(a.id))];
  const fallbackTitle = Array.from(`群聊 · ${chosen.map((a) => a.name).join("、")}`).slice(0, 100).join("");
  const canCreate = selected.length > 0 && !busy;

  function toggle(id: string): void {
    setSelected((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  }

  async function submit(): Promise<void> {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(selected, title.trim() === "" ? fallbackTitle : title.trim());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="settings"
      data-testid="group-backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="group-title"
        data-testid="group-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="group-title">
          新建群聊
        </h2>
        <p className="settings__intro">
          选几个同事一起聊。你发一条消息，他们会依次各自回复；每个人用自己的模型和权限。
        </p>

        <label className="settings__field">
          <span>群名（不填就用名字拼一个）</span>
          <input
            className="settings__input"
            value={title}
            maxLength={100}
            disabled={busy}
            placeholder={fallbackTitle}
            onChange={(event) => setTitle(event.target.value)}
            data-testid="group-title-input"
          />
        </label>

        <div className="group-members" data-testid="group-members">
          <div className="group-members__host">
            <span className="group-members__emoji" aria-hidden="true">
              {currentAgent.emoji}
            </span>
            <span>{currentAgent.name}</span>
            <span className="group-members__tag">当前对话的 Bot</span>
          </div>
          {candidates.length === 0 ? (
            <p className="panel__empty">现在只有这一个 Bot。先在左栏新建一个，才能组群聊。</p>
          ) : (
            candidates.map((a) => (
              <label key={a.id} className="group-member">
                <input
                  type="checkbox"
                  checked={selected.includes(a.id)}
                  disabled={busy}
                  onChange={() => toggle(a.id)}
                  data-testid="group-member"
                />
                <span className="group-member__emoji" aria-hidden="true">
                  {a.emoji}
                </span>
                <span>{a.name}</span>
              </label>
            ))
          )}
        </div>

        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="group-error">
            {error}
          </div>
        )}

        <div className="settings__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void submit()}
            disabled={!canCreate}
            data-testid="group-create"
          >
            {busy ? "创建中…" : "创建群聊"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 授权范围的中文。用户不需要知道 `exact_args` 是什么意思，只需要知道"它被允许了什么"。 */
/** 后台任务的状态文案。四个状态都要能一眼分清——"已停止"和"已超时"是两件事。 */
const JOB_STATUS_LABEL: Record<JobSummary["status"], string> = {
  running: "运行中",
  exited: "已完成",
  killed: "已停止",
  timedOut: "已超时",
};

/**
 * 后台任务面板。
 *
 * run_command 超过 5 秒会转后台。在那之前它只是对话里的一行文本和一句
 * "已转到后台 jobId=xxx"——用户看不见它、也停不了。这个面板就是那个入口：
 * 还在跑吗、跑到哪了、现在停不停。
 *
 * 轮询分两层：外层列表由 App 统一拉（徽标也要用），这里只在用户点开某一条时
 * 按 offset 追它的增量输出，任务到终态就停——已结束的任务不值得每秒一个请求。
 */
function JobsPanel({
  client,
  jobs,
  stopping,
  onClose,
  onStop,
}: {
  client: HibotClient;
  jobs: JobSummary[];
  /** 已经点了停止、进程还没退出的任务 id */
  stopping: ReadonlySet<string>;
  onClose: () => void;
  onStop: (jobId: string) => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const [openId, setOpenId] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [outputOffset, setOutputOffset] = useState(0);
  const [outputError, setOutputError] = useState<string | null>(null);

  // 打开某条任务的输出：先全量，再按 nextOffset 追增量；到终态就停
  useEffect(() => {
    if (openId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let nextOffset = 0;

    const stopPolling = (): void => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    const pull = async (): Promise<void> => {
      try {
        const read = await client.readJob(openId, nextOffset);
        if (cancelled) return;
        if (read.chunk !== "") {
          setOutput((cur) => (nextOffset === 0 ? read.chunk : cur + read.chunk));
        }
        nextOffset = read.nextOffset;
        setOutputOffset(read.nextOffset);
        setOutputError(null);
        if (read.snapshot.status !== "running") stopPolling();
      } catch (error) {
        if (cancelled) return;
        setOutputError(errorText(error));
        stopPolling();
      }
    };

    setOutput("");
    setOutputOffset(0);
    setOutputError(null);
    void pull();
    timer = setInterval(() => void pull(), 1_500);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [client, openId]);

  const active = jobs.find((job) => job.id === openId) ?? null;

  return (
    <div className="settings" data-testid="jobs-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--jobs"
        role="dialog"
        aria-modal="true"
        aria-labelledby="jobs-title"
        data-testid="jobs-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="jobs-title">
          后台任务
        </h2>
        <p className="settings__intro">
          超过 5 秒的命令会转到这里继续跑。它还在你的电脑上，你可以随时看输出或停掉。
        </p>

        {jobs.length === 0 ? (
          <p className="panel__empty">没有后台任务。长命令跑起来之后会出现在这里。</p>
        ) : (
          <ul className="jobs">
            {jobs.map((job) => {
              const isStopping = stopping.has(job.id);
              return (
                <li className="job" data-testid="job-item" key={job.id}>
                  <div className="job__head">
                    <span className={`job__status job__status--${job.status}`} data-testid="job-status">
                      {isStopping && job.status === "running" ? "停止中…" : JOB_STATUS_LABEL[job.status]}
                    </span>
                    <span className="job__time">始于 {formatLastActive(job.startedAt, Date.now())}</span>
                  </div>
                  <code className="job__command" title={job.command}>
                    {job.command}
                  </code>
                  <div className="job__meta">
                    {job.outputChars} 字符输出
                    {job.truncated ? "（已达缓冲上限，不再增长）" : ""}
                    {job.exitCode === null ? "" : `　退出码 ${job.exitCode}`}
                  </div>
                  <div className="job__actions">
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => setOpenId(job.id === openId ? null : job.id)}
                      data-testid="job-view"
                    >
                      {job.id === openId ? "收起输出" : "看输出"}
                    </button>
                    {job.status === "running" ? (
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => onStop(job.id)}
                        disabled={isStopping}
                        data-testid="job-stop"
                      >
                        {isStopping ? "停止中…" : "停止"}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {active === null ? null : (
          <div className="job__output-wrap">
            <div className="job__output-head">
              输出（{outputOffset} 字符）
              {active.truncated ? "　已达缓冲上限，更早的输出没有保留" : ""}
            </div>
            {outputError === null ? null : (
              <div className="settings__status settings__status--bad" role="alert">
                {outputError}
              </div>
            )}
            <pre className="job__output" data-testid="job-output">
              {output === "" ? "（还没有输出）" : output}
            </pre>
          </div>
        )}

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

const GRANT_SCOPE_LABEL: Record<GrantSummary["grantScope"], string> = {
  exact_args: "这一组参数",
  command_text: "这条命令",
  path: "这个路径",
  host: "这个域名",
};

/** 两个页签。待处理是"现在有几件事等我"，已处理是"过去它想干什么、我怎么答的" */
type ApprovalTab = "pending" | "history";

/**
 * 「需要你」面板：跨会话的待审批 + 已处理的历史 + 已记住的授权。
 *
 * 为什么需要它：审批卡只出现在当前会话底部，切到别的 Bot 就看不见了；
 * 而"总是允许"批准过什么、上周拒过什么，用户此前完全查不到。
 * 历史在这里现拉而不走 App 的 refreshApprovals：它只在面板打开时才有用，
 * 没必要让每次 SSE 事件都多打一个接口。
 */
function ApprovalsPanel({
  client,
  pending,
  grants,
  onClose,
  onDecide,
  onRevoke,
}: {
  client: HibotClient;
  pending: ApprovalSummary[];
  grants: GrantSummary[];
  onClose: () => void;
  onDecide: (id: string, decision: "once" | "always" | "deny") => void;
  onRevoke: (fingerprint: string) => void;
}): React.JSX.Element {
  const [tab, setTab] = useState<ApprovalTab>("pending");
  // null = 还没拉到。拉到之前页签上写「…」而不是 0：写 0 是在说假话
  const [history, setHistory] = useState<ApprovalSummary[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  const loadHistory = useCallback(async () => {
    try {
      setHistory(await client.listApprovalHistory(APPROVAL_HISTORY_LIMIT));
      setHistoryError(null);
    } catch (error) {
      setHistoryError(errorText(error));
    }
  }, [client]);

  // 打开面板就拉一次：两个页签上的数字要同时是对的，等切过去才拉会让「已处理」先显示空
  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // 切回「已处理」再拉一次：刚在待办里点掉的那几条，处理结果应该马上能查到
  useEffect(() => {
    if (tab === "history") void loadHistory();
  }, [tab, loadHistory]);

  return (
    <div className="settings" data-testid="approvals-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--approvals"
        role="dialog"
        aria-modal="true"
        aria-labelledby="approvals-title"
        data-testid="approvals-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="approvals-title">
          需要你
        </h2>

        {/*
          用 aria-pressed 的切换按钮，不用 role="tab"：真 tab 模式要配方向键与 roving tabindex，
          半套 ARIA 比不用更难用。两个按钮本来就是一次"看哪一份列表"的选择，读屏念成"按下/未按下"够了。
        */}
        <div className="approvals-tabs" role="group" aria-label="审批列表">
          <button
            type="button"
            aria-pressed={tab === "pending"}
            className={`approvals-tab${tab === "pending" ? " approvals-tab--active" : ""}`}
            onClick={() => setTab("pending")}
            data-testid="approvals-tab-pending"
          >
            待处理
            <span className="approvals-tab__count">{pending.length}</span>
          </button>
          <button
            type="button"
            aria-pressed={tab === "history"}
            className={`approvals-tab${tab === "history" ? " approvals-tab--active" : ""}`}
            onClick={() => setTab("history")}
            data-testid="approvals-tab-history"
          >
            已处理
            {/* 还没拉到就写省略号：这时候写 0，用户会以为真的没有历史 */}
            <span className="approvals-tab__count">{history === null ? "…" : history.length}</span>
          </button>
        </div>

        {tab === "pending" ? (
          <section data-testid="approvals-pending" aria-label="待处理">
            {pending.length === 0 ? (
              <p className="panel__empty">没有需要你决定的事。</p>
            ) : (
              <ul className="panel__list">
                {pending.map((item) => (
                  <li className="pending" data-testid="pending-item" key={item.id}>
                    <div className="pending__desc">{item.description}</div>
                    <div className="pending__reason">{item.reason}</div>
                    {item.argsPreview ? (
                      <details className="pending__args">
                        <summary>看看参数</summary>
                        <pre>{item.argsPreview}</pre>
                      </details>
                    ) : null}
                    <div className="pending__actions">
                      <button
                        className="btn btn--ghost btn--sm"
                        data-testid="pending-deny"
                        onClick={() => onDecide(item.id, "deny")}
                      >
                        拒绝
                      </button>
                      <button
                        className="btn btn--ghost btn--sm"
                        data-testid="pending-once"
                        onClick={() => onDecide(item.id, "once")}
                      >
                        允许这一次
                      </button>
                      {item.grantScope === null ? null : (
                        <button
                          className="btn btn--sm"
                          data-testid="pending-always"
                          onClick={() => onDecide(item.id, "always")}
                        >
                          总是允许
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : (
          <section data-testid="approvals-history" aria-label="已处理">
            {historyError === null ? null : <p className="panel__empty">{historyError}</p>}
            {history !== null && history.length === 0 && historyError === null ? (
              <p className="panel__empty">
                还没有处理过的审批。批准或拒绝之后，这里能查到是哪个 Bot 想做什么。
              </p>
            ) : null}
            {history !== null && history.length > 0 ? (
              <ul className="panel__list">
                {history.map((item) => (
                  <ApprovalHistoryItem item={item} key={item.id} />
                ))}
              </ul>
            ) : null}
          </section>
        )}

        <section data-testid="approvals-grants">
          <h3 className="panel__section">已记住的授权（{grants.length}）</h3>
          {grants.length === 0 ? (
            <p className="panel__empty">还没有记住任何授权。批准时选「总是允许」才会出现在这里。</p>
          ) : (
            <ul className="panel__list">
              {grants.map((grant) => (
                <li className="grant" data-testid="grant-item" key={grant.fingerprint}>
                  <div className="grant__head">
                    <code className="grant__tool">{grant.toolName}</code>
                    <span className="grant__scope">{GRANT_SCOPE_LABEL[grant.grantScope]}</span>
                    <span className="grant__expiry">{formatGrantExpiry(grant.expiresAt, Date.now())}</span>
                  </div>
                  <div className="grant__desc">{grant.description}</div>
                  <button
                    className="btn btn--ghost btn--sm"
                    data-testid="grant-revoke"
                    onClick={() => onRevoke(grant.fingerprint)}
                  >
                    撤销
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 一条已处理的审批。
 *
 * 「哪个 Bot」是这张卡的重点：历史是跨会话的，只看到"运行命令：rmdir"想不起是谁要干的。
 * Bot 被删了就直说"已删除的 Bot"，不编造名字。
 */
function ApprovalHistoryItem({ item }: { item: ApprovalSummary }): React.JSX.Element | null {
  // 宿主的历史接口只返回终态；旧宿主万一混进待处理，这里静默跳过而不是显示一个空徽标
  if (!isDecided(item.status)) return null;
  const status = item.status;

  return (
    <li className="history" data-testid="history-item">
      <div className="history__head">
        <span
          className={`history-status history-status--${approvalStatusTone(status)}`}
          data-testid="history-status"
        >
          {approvalStatusLabel(status)}
        </span>
        <span className="history__time">{formatDecidedAt(item.decidedAt, Date.now())}</span>
        <span className="history__bot">{item.agentName || "已删除的 Bot"}</span>
      </div>
      <div className="history__desc">{item.description}</div>
      <div className="history__reason">{item.reason}</div>
      {item.argsPreview ? (
        <details className="history__args">
          <summary>看看参数</summary>
          <pre>{item.argsPreview}</pre>
        </details>
      ) : null}
    </li>
  );
}
