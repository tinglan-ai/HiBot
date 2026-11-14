import type { DomainEvent, HealthResponse, SessionSummary } from "@hibot/protocol";

/**
 * 宿主客户端。唯一职责：把 HTTP 命令与 SSE 流包成类型安全的方法。
 * 渲染器里没有其它 transport（RPC 契约 §1）。
 */
export interface HibotClient {
  health(): Promise<HealthResponse>;
  listSessions(): Promise<SessionSummary[]>;
  createSession(agentId: string, title?: string): Promise<SessionSummary>;
  listMessages(sessionId: string): Promise<MessageView[]>;
  sendMessage(sessionId: string, text: string, clientMessageId: string): Promise<void>;
  /** 订阅事件流；返回取消函数 */
  subscribe(onEvent: (event: DomainEvent) => void, onError: (message: string) => void): () => void;
}

export interface PartView {
  id: string;
  kind: "text" | "reasoning" | "tool_call" | "attachment";
  content: string;
}

export interface MessageView {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  createdAt: number;
  parts: PartView[];
}

export function createClient(origin: string, token: string): HibotClient {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${origin}${path}`, { ...init, headers: { ...headers, ...init?.headers } });
    if (!res.ok) {
      const body = await res.text();
      let detail = body;
      try {
        detail = (JSON.parse(body) as { detail?: string }).detail ?? body;
      } catch {
        /* keep raw */
      }
      throw new Error(detail || `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  // 渲染器侧的行内映射：协议里的 snake_case → 视图的 camelCase
  interface RawMessage {
    id: string;
    sessionId: string;
    role: MessageView["role"];
    createdAt: number;
    parts: Array<{ id: string; kind: PartView["kind"]; content: string }>;
  }

  return {
    health: () => json<HealthResponse>("/v1/health"),

    async listSessions() {
      const r = await json<{ sessions: SessionSummary[] }>("/v1/sessions");
      return r.sessions;
    },

    async createSession(agentId, title) {
      const r = await json<{ session: SessionSummary }>("/v1/sessions", {
        method: "POST",
        body: JSON.stringify({ agentId, ...(title ? { title } : {}) }),
      });
      return r.session;
    },

    async listMessages(sessionId) {
      const r = await json<{ messages: RawMessage[] }>(`/v1/sessions/${sessionId}/messages`);
      return r.messages;
    },

    async sendMessage(sessionId, text, clientMessageId) {
      await json(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text, clientMessageId }),
      });
    },

    subscribe(onEvent, onError) {
      const controller = new AbortController();

      void (async () => {
        try {
          const res = await fetch(`${origin}/v1/events`, {
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";

          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let boundary = buffer.search(/\r?\n\r?\n/);
            while (boundary !== -1) {
              const raw = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);

              const data = raw
                .split(/\r?\n/)
                .filter((l) => l.startsWith("data:"))
                .map((l) => l.slice(5).trimStart())
                .join("\n");

              if (data) {
                try {
                  onEvent(JSON.parse(data) as DomainEvent);
                } catch {
                  /* 忽略坏帧，不要让一条脏数据打断整条流 */
                }
              }
              boundary = buffer.search(/\r?\n\r?\n/);
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            onError(error instanceof Error ? error.message : String(error));
          }
        }
      })();

      return () => controller.abort();
    },
  };
}
