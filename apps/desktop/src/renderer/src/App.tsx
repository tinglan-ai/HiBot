import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createClient, type ApprovalView, type MessageView } from "./lib/client.js";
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

export function App(): React.JSX.Element {
  const client = useMemo(() => createClient(window.hibot.origin, window.hibot.token), []);
  const [conn, setConn] = useState<Conn>("connecting");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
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
        const [messages, approvals] = await Promise.all([
          client.listMessages(session.id),
          // 应用重启后审批记录还在库里，回合却没了；这里拉出来让用户看到"有一条待确认"
          client.listApprovals(session.id).catch(() => [] as ApprovalView[]),
        ]);
        if (!cancelled) {
          dispatch({ type: "reset", messages, approvals });
          setConn("online");
        }
      } catch (error) {
        if (!cancelled) {
          setConn("offline");
          dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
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
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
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
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [client, sessionId]);

  const decide = useCallback(
    async (approvalId: string, decision: "once" | "always" | "deny") => {
      // 先乐观移除卡片：连点两次会变成两个请求，第二个必然 409
      dispatch({ type: "approval_decided", approvalId });
      try {
        await client.decideApproval(approvalId, decision);
      } catch (error) {
        dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    },
    [client],
  );

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">HiBot</span>
        <span className={`pill pill--${conn === "online" ? "ok" : conn === "offline" ? "bad" : "idle"}`}>
          <span className="pill__dot" aria-hidden="true" />
          {conn === "online" ? "已连接" : conn === "offline" ? "未连接" : "连接中"}
        </span>
      </header>

      <div className="chat" ref={scrollRef}>
        {state.messages.length === 0 ? (
          <div className="empty">
            <p className="empty__title">说点什么试试</p>
            <p className="empty__hint">我可以读写文件、执行命令，动你电脑上的东西前会先问你</p>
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
