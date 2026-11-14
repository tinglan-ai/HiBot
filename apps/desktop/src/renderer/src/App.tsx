import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AgentSummary, ApprovalSummary, GrantSummary } from "@hibot/protocol";
import { BOT_EMOJIS, PERSONA_TEMPLATES, validateBotForm, type BotFormValues } from "./lib/agents.js";
import { createClient, type ApprovalView, type HibotClient, type MessageView } from "./lib/client.js";
import {
  approvalStatusLabel,
  approvalStatusTone,
  formatDecidedAt,
  isDecided,
} from "./lib/approvals.js";
import { keyLabel, validateModelForm, type ModelFormErrors, type ModelFormValues } from "./lib/settings.js";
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

/** 一次拉多少条已处理审批。50 条足够翻"上周它想动我什么"，再多面板自己就要滚很久 */
const APPROVAL_HISTORY_LIMIT = 50;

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
  const [botFormOpen, setBotFormOpen] = useState(false);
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
   * 选中一个 Bot：有会话就直接用，没有就现场建一个，然后载入历史。
   * 会话在"选中时"建而不是启动时批量建——新建的 Bot 用户可能永远不聊，省一堆空会话。
   */
  const selectAgent = useCallback(
    async (agent: AgentSummary) => {
      const seq = (loadSeqRef.current += 1);
      setCurrentAgentId(agent.id);
      try {
        const sid = agent.sessionId ?? (await client.createSession(agent.id, "新对话")).id;
        // 记下刚建的会话：再点回这个 Bot 不该又建一个新的。
        // 活跃时间也一起记上：宿主那份只在建会话时更新，刚聊完却写"还没聊过"是假话
        if (agent.sessionId === null) {
          setAgents((list) =>
            list.map((a) => (a.id === agent.id ? { ...a, sessionId: sid, lastActiveAt: Date.now() } : a)),
          );
        }
        if (seq !== loadSeqRef.current) return;
        activeSessionRef.current = sid;
        setSessionId(sid);
        const [messages, approvals] = await Promise.all([
          client.listMessages(sid),
          // 应用重启后审批记录还在库里，切回来要让用户看到"还等你点头"
          client.listApprovals(sid).catch(() => [] as ApprovalView[]),
        ]);
        if (seq !== loadSeqRef.current) return;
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
      }
    },
    [client],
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
      client.listPendingApprovals().catch(() => [] as ApprovalSummary[]),
      client.listGrants().catch(() => [] as GrantSummary[]),
    ]);
    setPending(nextPending);
    setGrants(nextGrants);
  }, [client]);

  // 启动时先拉一次：应用重启后审批记录还在库里，徽标不能等到下一条事件才亮
  useEffect(() => {
    void refreshApprovals();
  }, [refreshApprovals]);

  // 2) 事件流：只订阅一次，按当前会话过滤。切换 Bot 时不断流，别的 Bot 的 token 只是不进来
  useEffect(() => {
    const unsubscribe = client.subscribe(
      (event) => {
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
    );
    return unsubscribe;
  }, [client, refreshApprovals]);

  // 3) 贴底才自动滚动（避免打断用户向上翻）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [state.messages]);

  const sending = sessionId !== null && sendingFor === sessionId;
  // 一个 Bot 都不剩（把最后一个归档掉了）：主区域要说清下一步，别继续吊着"跟 HiBot 说点什么"
  const noBot = agents.length === 0 && conn === "online";

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || sessionId === null || sendingFor === sessionId) return;
    const sid = sessionId;
    // ref 和 state 一起动：selectAgent 只认得了 ref（异步回调里读 state 是旧闭包）
    sendingForRef.current = sid;
    setSendingFor(sid);
    setDraft("");
    // 左栏的"最后活跃"跟着这一次发送走，别等下一次启动才发现它已经聊天了
    setAgents((list) => list.map((a) => (a.sessionId === sid ? { ...a, lastActiveAt: Date.now() } : a)));
    try {
      await client.sendMessage(sid, text, crypto.randomUUID());
    } catch (error) {
      dispatch({ type: "error", message: errorText(error) });
    } finally {
      // 等待期间可能切到别的 Bot 又发了消息，别把别人的"发送中"清掉
      if (sendingForRef.current === sid) sendingForRef.current = null;
      setSendingFor((cur) => (cur === sid ? null : cur));
      // POST 返回就代表这一回合结束了（成功或异常）。error 事件不带 sessionId 时
      // message.completed 可能永远不来，不主动清就会留下一条永远指向旧消息的记录
      streamingRef.current.delete(sid);
      inputRef.current?.focus();
    }
  }, [client, draft, sendingFor, sessionId]);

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
  const closeBotForm = useCallback(() => setBotFormOpen(false), []);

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

  const currentAgent = agents.find((a) => a.id === currentAgentId) ?? null;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar__left">
          <span className="brand">HiBot</span>
          {/* 当前在跟谁说话，右上角状态旁边一眼能看到；切 Bot 时不靠猜 */}
          <span className="topbar__bot" data-testid="current-bot">
            {currentAgent ? `${currentAgent.emoji} ${currentAgent.name}` : ""}
          </span>
        </div>
        <div className="topbar__actions">
          <span className={`pill pill--${conn === "online" ? "ok" : conn === "offline" ? "bad" : "idle"}`}>
            <span className="pill__dot" aria-hidden="true" />
            {conn === "online" ? "已连接" : conn === "offline" ? "未连接" : "连接中"}
          </span>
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
              onClick={() => setBotFormOpen(true)}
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
              placeholder="发消息…（Enter 发送，Shift+Enter 换行）"
              // placeholder 不算标签：读屏只会念"编辑框"，用户得自己试出来这是发消息的地方
              aria-label="消息内容"
              rows={1}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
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
                disabled={!draft.trim() || sessionId === null}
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

      {botFormOpen ? (
        <NewBotModal
          client={client}
          onClose={closeBotForm}
          onCreated={(agent) => {
            // 先关弹层再选中：新 Bot 拉到历史之前，左栏就应该出现并高亮它
            setAgents((list) => [...list, agent]);
            setBotFormOpen(false);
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
}: {
  message: MessageView;
  streaming: boolean;
  /** 消息归属的 Bot 名字：跟文案张聊却署名 HiBot，人和 Bot 就串了 */
  botName: string;
}): React.JSX.Element {
  const isUser = message.role === "user";
  const text = messageText(message);
  const reasoning = messageReasoning(message);

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`}>
      <div className="msg__role">{isUser ? "你" : botName}</div>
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
  const [form, setForm] = useState<ModelFormValues>({ baseURL: "", model: "", apiKey: "" });
  // undefined = 还没拉到配置，null = 宿主明确说没有密钥。合成一个值会让面板刚打开就说假话
  const [keyTail, setKeyTail] = useState<string | null | undefined>(undefined);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);
  // 校验每帧现算，但红字等用户动过手再出：一打开就满屏报错太凶
  const [dirty, setDirty] = useState(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const saved = await client.getModelSettings();
        if (cancelled) return;
        setForm({ baseURL: saved.baseURL, model: saved.model, apiKey: "" });
        setKeyTail(saved.keyTail);
      } catch (error) {
        if (!cancelled) setStatus({ text: errorText(error), tone: "bad" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const check = validateModelForm(form);
  const errors: ModelFormErrors = check.ok ? {} : check.errors;

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateModelForm(form);
    if (!result.ok) return;
    setBusy(true);
    try {
      const saved = await client.saveModelSettings(result.payload);
      setKeyTail(saved.keyTail);
      setForm((f) => ({ ...f, apiKey: "" }));
      setStatus({ text: "已保存", tone: "ok" });
      onSaved();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  // 测的是宿主里已保存的配置，所以表单不合法时不给点：不然测出来的和眼前看到的不是一回事
  async function test(): Promise<void> {
    setBusy(true);
    try {
      const result = await client.testModel();
      setStatus({ text: result.message, tone: result.ok ? "ok" : "bad" });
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
        className="settings__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        data-testid="settings-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="settings-title">
          模型设置
        </h2>
        <p className="settings__intro">填你自己的网关地址和密钥。密钥只存在这台机器上，界面只会回显尾号。</p>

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

        <div
          className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
          data-testid="settings-status"
          role="status"
        >
          {status?.text ?? ""}
        </div>

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
          <button
            className="btn btn--ghost"
            onClick={() => void test()}
            disabled={!check.ok || busy}
            data-testid="settings-test"
          >
            测试连接
          </button>
          <button className="btn" onClick={() => void save()} disabled={!check.ok || busy} data-testid="settings-save">
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 新建 Bot。
 *
 * 只做"名字 + 头像 + 人格"三件事：12 个 SVG 头像、上传裁剪、三走向导是 HIB-050a~e 的事。
 * 遮罩 + 面板 + Esc + 点遮罩关这套照搬设置面板——两个弹层长得像两个产品，用户要多想一遍。
 */
function NewBotModal({
  client,
  onClose,
  onCreated,
}: {
  client: HibotClient;
  onClose: () => void;
  /** 建好后把新 Bot 交给主界面：追加到左栏并选中，弹层自己不再管列表 */
  onCreated: (agent: AgentSummary) => void;
}): React.JSX.Element {
  const [form, setForm] = useState<BotFormValues>({ name: "", emoji: BOT_EMOJIS[0], persona: "" });
  // 一打开就满屏红字太凶：动过手才显示校验
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);
  const dialogRef = useDialogFocus<HTMLFormElement>(onClose);

  const check = validateBotForm(form);
  const errors = check.ok ? {} : check.errors;

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateBotForm(form);
    if (!result.ok) {
      setDirty(true);
      return;
    }
    setBusy(true);
    try {
      onCreated(await client.createAgent(result.payload));
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings" data-testid="bot-backdrop" onClick={onClose}>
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
          新建 Bot
        </h2>
        <p className="settings__intro">给它一个名字和一句人格。人格会拼进系统提示，决定它怎么说话、负责什么。</p>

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

        <div
          className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
          role="status"
        >
          {status?.text ?? ""}
        </div>

        <div className="settings__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} data-testid="bot-cancel">
            取消
          </button>
          <button type="submit" className="btn" disabled={!check.ok || busy} data-testid="bot-save">
            {busy ? "创建中…" : "创建"}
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

/** 授权范围的中文。用户不需要知道 `exact_args` 是什么意思，只需要知道"它被允许了什么"。 */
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
