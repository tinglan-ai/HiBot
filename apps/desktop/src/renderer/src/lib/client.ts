import {
  // 同一个 schema 既是值（校验入口数据）也是类型（契约类型）。
  DomainEvent as DomainEventSchema,
  type AgentSummary,
  type ApprovalSummary,
  type CreateAgentInput,
  type DomainEvent,
  type GrantSummary,
  type HealthResponse,
  type ModelSettings,
  type ModelTestResult,
  type SaveModelSettingsInput,
  type SessionSummary,
  type UpdateAgentInput,
} from "@hibot/protocol";

/**
 * 宿主客户端。唯一职责：把 HTTP 命令与 SSE 流包成类型安全的方法。
 * 渲染器里没有其它 transport（RPC 契约 §1）。
 */
export interface HibotClient {
  health(): Promise<HealthResponse>;
  /** 左栏的 Bot 列表。带 sessionId / lastActiveAt，切换时不用再问一次会话 */
  listAgents(): Promise<AgentSummary[]>;
  createAgent(input: CreateAgentInput): Promise<AgentSummary>;
  updateAgent(agentId: string, input: UpdateAgentInput): Promise<AgentSummary>;
  /**
   * 归档（软删）。只是从列表里收起来：会话和消息都留着，
   * 所以用户点错了还能从「已归档」里请回来，不是不可逆操作。
   */
  archiveAgent(agentId: string): Promise<boolean>;
  /** 已归档的 Bot。和 listAgents 分开取：正常列表里不该出现它们 */
  listArchivedAgents(): Promise<AgentSummary[]>;
  /** 取消归档；返回恢复后的 Bot（可能带新的 sessionId/lastActiveAt） */
  restoreAgent(agentId: string): Promise<AgentSummary>;
  listSessions(): Promise<SessionSummary[]>;
  createSession(agentId: string, title?: string): Promise<SessionSummary>;
  listMessages(sessionId: string): Promise<MessageView[]>;
  sendMessage(sessionId: string, text: string, clientMessageId: string): Promise<void>;
  /** 中断当前回合；没有回合在跑时返回 false（幂等） */
  interrupt(sessionId: string): Promise<boolean>;
  /** 审批决定。once = 只这一次，always = 批准并记住（需要 grantScope），deny = 拒绝 */
  decideApproval(approvalId: string, decision: "once" | "always" | "deny"): Promise<void>;
  /** 恢复待决审批（应用重连时用） */
  listApprovals(sessionId: string): Promise<ApprovalView[]>;
  /**
   * 所有会话的待审批。顶栏的「需要你」要回答的是"现在有几件事在等我"，
   * 而不是"当前这个对话里有没有"——切走一个 Bot 时用户也在等。
   */
  listPendingApprovals(): Promise<ApprovalSummary[]>;
  /**
   * 已处理的审批（批准/拒绝/超时），按处理时间倒序。
   *
   * 待办列表回答不了"上周它想删我什么、我拒了没有"——那个问题要靠这份历史。
   */
  listApprovalHistory(limit?: number): Promise<ApprovalSummary[]>;
  /** 记住过的授权。用户有权知道"我到底给了它多少权限" */
  listGrants(): Promise<GrantSummary[]>;
  /** 撤销一条授权；返回 false 表示宿主那边本来就没有这条 */
  revokeGrant(fingerprint: string): Promise<boolean>;
  /** 模型接入配置；密钥只回流尾号，明文永远不出宿主进程 */
  getModelSettings(): Promise<ModelSettings>;
  /** 保存后返回最新配置；apiKey 省略 = 沿用已存的密钥 */
  saveModelSettings(input: SaveModelSettingsInput): Promise<ModelSettings>;
  /** 用宿主里"已保存"的配置真打一次请求，结果拿人话回来 */
  testModel(): Promise<ModelTestResult>;
  /** 订阅事件流；返回取消函数 */
  subscribe(onEvent: (event: DomainEvent) => void, onError: (message: string) => void): () => void;
}

export interface PartView {
  id: string;
  kind: "text" | "reasoning" | "tool_call" | "attachment";
  content: string;
}

export interface ApprovalView {
  id: string;
  toolName: string;
  description: string;
  reason: string;
  argsPreview: string;
  grantScope: "exact_args" | "command_text" | "path" | "host" | null;
  expiresAt: number;
}

export interface MessageView {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  createdAt: number;
  parts: PartView[];
}

/** JSON.parse 的静默版：坏帧返回 undefined，由调用方决定丢弃还是上报。 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createClient(origin: string, token: string): HibotClient {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${origin}${path}`, { ...init, headers: { ...headers, ...init?.headers } });
    if (!res.ok) {
      const body = await res.text();
      let detail = body;
      try {
        // as: 只读一个可选字段，读不到就退回原文；不属于形状检查逃逸
        detail = (JSON.parse(body) as { detail?: string }).detail ?? body;
      } catch {
        /* keep raw */
      }
      throw new Error(detail || `HTTP ${res.status}`);
    }
    // as: 响应形状由 @hibot/protocol 的 schema 定义，这里的 T 是调用方按契约给的
    return (await res.json()) as T;
  }

  // 协议消息形状（与 DomainEvent.message.created 保持一致，只用于历史接口的收窄）
  interface RawMessage {
    id: string;
    sessionId: string;
    role: MessageView["role"];
    createdAt: number;
    parts: Array<{ id: string; kind: PartView["kind"]; content: string }>;
  }

  return {
    health: () => json<HealthResponse>("/v1/health"),

    async listAgents() {
      const r = await json<{ agents: AgentSummary[] }>("/v1/agents");
      return r.agents;
    },

    async createAgent(input) {
      const r = await json<{ agent: AgentSummary }>("/v1/agents", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return r.agent;
    },

    async updateAgent(agentId, input) {
      const r = await json<{ agent: AgentSummary }>(`/v1/agents/${agentId}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      });
      return r.agent;
    },

    async archiveAgent(agentId) {
      const body = await json<{ archived: boolean }>(`/v1/agents/${encodeURIComponent(agentId)}`, {
        method: "DELETE",
      });
      return body.archived;
    },

    async listArchivedAgents() {
      const body = await json<{ agents: AgentSummary[] }>("/v1/agents/archived");
      return body.agents;
    },

    async restoreAgent(agentId) {
      const body = await json<{ agent: AgentSummary }>(`/v1/agents/${encodeURIComponent(agentId)}/restore`, {
        method: "POST",
      });
      return body.agent;
    },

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

    async interrupt(sessionId) {
      const r = await json<{ aborted: boolean }>(`/v1/sessions/${sessionId}/interrupt`, { method: "POST" });
      return r.aborted;
    },

    async decideApproval(approvalId, decision) {
      await json(`/v1/approvals/${approvalId}/decide`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
    },

    async listApprovals(sessionId) {
      const body = await json<{ approvals: ApprovalView[] }>(`/v1/approvals?sessionId=${sessionId}`);
      return body.approvals;
    },

    async listPendingApprovals() {
      const body = await json<{ approvals: ApprovalSummary[] }>("/v1/approvals");
      return body.approvals;
    },

    async listApprovalHistory(limit = 50) {
      const body = await json<{ approvals: ApprovalSummary[] }>(`/v1/approvals/history?limit=${limit}`);
      return body.approvals;
    },

    async listGrants() {
      const body = await json<{ grants: GrantSummary[] }>("/v1/grants");
      return body.grants;
    },

    async revokeGrant(fingerprint) {
      // 指纹是宿主生成的，不保证路径安全，拼进 URL 前先编码
      const body = await json<{ revoked: boolean }>(`/v1/grants/${encodeURIComponent(fingerprint)}`, {
        method: "DELETE",
      });
      return body.revoked;
    },

    getModelSettings: () => json<ModelSettings>("/v1/settings/model"),

    saveModelSettings: (input) =>
      json<ModelSettings>("/v1/settings/model", { method: "PUT", body: JSON.stringify(input) }),

    testModel: () => json<ModelTestResult>("/v1/settings/model/test", { method: "POST" }),

    subscribe(onEvent, onError) {
      const controller = new AbortController();
      // 组件卸载时会主动 abort；那种情况不是"断线"，不能弹错。
      // 光看 signal.aborted 不够：对端先关流、我们后 abort 时两者难以区分，所以单记一个标志位。
      let closedByUs = false;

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
                // 入口数据必须过同一个 schema：旧宿主 + 新 UI 的字段错位要在这里被挡住，
                // 而不是让 undefined 一路流到渲染器里。
                const parsed = DomainEventSchema.safeParse(safeJson(data));
                if (parsed.success) onEvent(parsed.data);
                else if (import.meta.env.DEV) {
                  console.warn("[hibot] 丢弃不合契约的事件帧", parsed.error.issues, data.slice(0, 200));
                }
              }
              boundary = buffer.search(/\r?\n\r?\n/);
            }
          }

          // 读到流尾：对端把连接关了（宿主重启、代理空闲超时）。
          // 以前这里直接 break，界面就一直显示"已连接"、半截回复挂着常驻光标——
          // 用户看到的"在线"是假的。本轮不做自动重连，但必须让状态变回离线并说清楚。
          if (!closedByUs) {
            onError("连接已断开，回复可能不完整。重启应用可以恢复连接。");
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            onError(error instanceof Error ? error.message : String(error));
          }
        }
      })();

      return () => {
        closedByUs = true;
        controller.abort();
      };
    },
  };
}
