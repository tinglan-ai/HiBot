import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createClient, type ApprovalView, type HibotClient, type MessageView } from "./lib/client.js";
import { keyLabel, validateModelForm, type ModelFormErrors, type ModelFormValues } from "./lib/settings.js";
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
function keepFocusInside(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "Tab") return;
  const focusables = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")];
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
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // null = 还没问过宿主。未配置时首屏要给引导，否则用户对着一个"能打字但发不出去"的框发愣
  const [modelReady, setModelReady] = useState<boolean | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 1) 健康探测 + 建会话 + 拉历史 + 恢复待决审批
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await client.health();
        const sessions = await client.listSessions();
        const session = sessions[0] ?? (await client.createSession("default", "新对话"));
        if (cancelled) return;
        setSessionId(session.id);
        const [messages, approvals, modelSettings] = await Promise.all([
          client.listMessages(session.id),
          // 应用重启后审批记录还在库里，回合却没了；这里拉出来让用户看到"有一条待确认"
          client.listApprovals(session.id).catch(() => [] as ApprovalView[]),
          // 拉不到就当未知（不显示引导），不要让一个次要请求拖垮首屏
          client.getModelSettings().catch(() => null),
        ]);
        if (!cancelled) {
          dispatch({ type: "reset", messages, approvals });
          setModelReady(modelSettings?.configured ?? null);
          setConn("online");
        }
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
  }, [client]);

  // 2) 订阅事件流
  useEffect(() => {
    if (!sessionId) return;
    const unsubscribe = client.subscribe(
      (event) => {
        if ("sessionId" in event && event.sessionId !== sessionId) return;
        dispatch({ type: "event", event });
      },
      (message) => {
        setConn("offline");
        dispatch({ type: "error", message });
      },
    );
    return unsubscribe;
  }, [client, sessionId]);

  // 3) 贴底才自动滚动（避免打断用户向上翻）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [state.messages]);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || !sessionId || sending) return;
    setSending(true);
    setDraft("");
    try {
      await client.sendMessage(sessionId, text, crypto.randomUUID());
    } catch (error) {
      dispatch({ type: "error", message: errorText(error) });
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }, [client, draft, sending, sessionId]);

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
        <span className="brand">HiBot</span>
        <div className="topbar__actions">
          <span className={`pill pill--${conn === "online" ? "ok" : conn === "offline" ? "bad" : "idle"}`}>
            <span className="pill__dot" aria-hidden="true" />
            {conn === "online" ? "已连接" : conn === "offline" ? "未连接" : "连接中"}
          </span>
          <button
            className="btn btn--ghost btn--sm"
            onClick={() => setSettingsOpen(true)}
            data-testid="open-settings"
          >
            设置
          </button>
        </div>
      </header>

      <div className="chat" ref={scrollRef}>
        {state.messages.length === 0 ? (
          <div className="empty">
            <p className="empty__title">{modelReady === false ? "先接上你自己的模型" : "说点什么试试"}</p>
            <p className="empty__hint">
              {modelReady === false
                ? "点右上角「设置」，填上网关地址、模型名和 API Key。密钥只存在这台机器上。"
                : "我可以读写文件、执行命令，动你电脑上的东西前会先问你"}
            </p>
          </div>
        ) : (
          <ul className="thread">
            {state.messages.map((m) => (
              <MessageRow key={m.id} message={m} streaming={state.streamingId === m.id} />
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
          <button className="btn" onClick={() => void send()} disabled={!draft.trim()} data-testid="send">
            发送
          </button>
        )}
      </footer>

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
    </div>
  );
}

function MessageRow({ message, streaming }: { message: MessageView; streaming: boolean }): React.JSX.Element {
  const isUser = message.role === "user";
  const text = messageText(message);
  const reasoning = messageReasoning(message);

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`}>
      <div className="msg__role">{isUser ? "你" : "HiBot"}</div>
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

