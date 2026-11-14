import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createClient, type MessageView } from "./lib/client.js";
import { chatReducer, initialChatState, messageReasoning, messageText } from "./state/chat.js";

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

  // 1) 健康探测 + 建会话 + 拉历史
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await client.health();
        const sessions = await client.listSessions();
        const session = sessions[0] ?? (await client.createSession("default", "新对话"));
        if (cancelled) return;
        setSessionId(session.id);
        const messages = await client.listMessages(session.id);
        if (!cancelled) {
          dispatch({ type: "reset", messages });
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
            <p className="empty__hint">这是垂直切片：输入框 → HTTP → 流式事件 → 屏幕</p>
          </div>
        ) : (
          <ul className="thread">
            {state.messages.map((m) => (
              <MessageRow
                key={m.id}
                message={m}
                streaming={state.streamingId === m.id}
              />
            ))}
          </ul>
        )}

        {state.error ? <div className="error">{state.error}</div> : null}
      </div>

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
        <button className="btn" onClick={() => void send()} disabled={!draft.trim() || sending}>
          {sending ? "发送中" : "发送"}
        </button>
      </footer>
    </div>
  );
}

function MessageRow({ message, streaming }: { message: MessageView; streaming: boolean }): React.JSX.Element {
  const text = messageText(message);
  const reasoning = messageReasoning(message);
  const isUser = message.role === "user";

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`}>
      <div className="msg__role">{isUser ? "你" : "HiBot"}</div>
      {reasoning ? <div className="msg__reasoning">{reasoning}</div> : null}
      <div className="msg__text" data-testid={isUser ? "user-text" : "bot-text"}>
        {text}
        {streaming ? <span className="caret" aria-hidden="true" /> : null}
      </div>
    </li>
  );
}
