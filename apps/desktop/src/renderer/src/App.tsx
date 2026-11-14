import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AgentSummary, ApprovalSummary, GrantSummary } from "@hibot/protocol";
import { BOT_EMOJIS, PERSONA_TEMPLATES, validateBotForm, type BotFormValues } from "./lib/agents.js";
import { createClient, type ApprovalView, type HibotClient, type MessageView } from "./lib/client.js";
import { keyLabel, validateModelForm, type ModelFormErrors, type ModelFormValues } from "./lib/settings.js";
import { formatGrantExpiry, formatLastActive } from "./lib/time.js";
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

/** 错误统一给用户看 message；String(error) 会吐出 "[object Object]"，那种提示等于没给 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Tab 不该摸到遮罩后面的输入框（设计系统 §4 Dialog：焦点陷阱） */
function keepFocusInside(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab") return;
  const focusables = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), textarea:not(:disabled)"),
  ];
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
  // null = 还没问过宿主。未配置时首屏要给引导，否则用户对着一个"能打字但发不出去"的框发愣
  const [modelReady, setModelReady] = useState<boolean | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 事件流只订阅一次，当前会话靠 ref 取：切 Bot 时重建订阅会把正在流式的连接掐掉
  const activeSessionRef = useRef<string | null>(null);
  // 连点两个 Bot 会并发载入两次，只有最后一次允许写进界面
  const loadSeqRef = useRef(0);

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

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || sessionId === null || sendingFor === sessionId) return;
    const sid = sessionId;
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
      setSendingFor((cur) => (cur === sid ? null : cur));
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
                </li>
              );
            })}
            {agents.length === 0 ? <li className="bot-list__empty">还没有 Bot</li> : null}
          </ul>
          <button
            className="btn btn--ghost btn--sm sidebar__new"
            onClick={() => setBotFormOpen(true)}
            data-testid="bot-new"
          >
            + 新建 Bot
          </button>
        </aside>

        <main className="main">
          <div className="chat" ref={scrollRef}>
            {state.messages.length === 0 ? (
              <div className="empty">
                <p className="empty__title">
                  {modelReady === false ? "先接上你自己的模型" : `跟「${currentAgent?.name ?? "HiBot"}」说点什么`}
                </p>
                <p className="empty__hint">
                  {modelReady === false
                    ? "点右上角「设置」，填上网关地址、模型名和 API Key。密钥只存在这台机器上。"
                    : "我可以读写文件、执行命令，动你电脑上的东西前会先问你"}
                </p>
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

            {state.error ? <div className="error">{state.error}</div> : null}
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
          pending={pending}
          grants={grants}
          onClose={closeApprovals}
          onDecide={(id, decision) => void decideFromPanel(id, decision)}
          onRevoke={(fingerprint) => void revokeGrant(fingerprint)}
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

  // Esc 关闭：模态层不给键盘出口，用户就只能去够那个叉
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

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

  // Esc 关闭：模态层不给键盘出口，用户就只能去够鼠标
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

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

/** 授权范围的中文。用户不需要知道 `exact_args` 是什么意思，只需要知道"它被允许了什么"。 */
const GRANT_SCOPE_LABEL: Record<GrantSummary["grantScope"], string> = {
  exact_args: "这一组参数",
  command_text: "这条命令",
  path: "这个路径",
  host: "这个域名",
};

/**
 * 「需要你」面板：跨会话的待审批 + 已记住的授权。
 *
 * 为什么需要它：审批卡只出现在当前会话底部，切到别的 Bot 就看不见了；
 * 而"总是允许"批准过什么，用户此前完全查不到，只能等它过期。
 */
function ApprovalsPanel({
  pending,
  grants,
  onClose,
  onDecide,
  onRevoke,
}: {
  pending: ApprovalSummary[];
  grants: GrantSummary[];
  onClose: () => void;
  onDecide: (id: string, decision: "once" | "always" | "deny") => void;
  onRevoke: (fingerprint: string) => void;
}): React.JSX.Element {
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="settings" data-testid="approvals-backdrop" onClick={onClose}>
      <div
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

        <section data-testid="approvals-pending">
          <h3 className="panel__section">等你决定（{pending.length}）</h3>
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
