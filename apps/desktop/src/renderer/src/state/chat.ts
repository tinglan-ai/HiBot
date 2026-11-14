import type { DomainEvent } from "@hibot/protocol";
import type { MessageView } from "../lib/client.js";

/**
 * 会话状态 + 事件折叠。
 *
 * 铁律（ADR-0005）：
 * - 流式 token 只进这里，**不进 TanStack Query 缓存**
 * - reducer 必须是纯函数，便于用录制的 fixture 回放测试
 * - 同一 partId 的 delta 会重复到达（重连重放），必须幂等
 */
export interface ChatState {
  messages: MessageView[];
  /** 正在流式输出的消息 id */
  streamingId: string | null;
  error: string | null;
}

export const initialChatState: ChatState = { messages: [], streamingId: null, error: null };

export type ChatAction =
  | { type: "reset"; messages: MessageView[] }
  | { type: "event"; event: DomainEvent }
  | { type: "error"; message: string };

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "reset":
      return { messages: action.messages, streamingId: null, error: null };

    case "error":
      return { ...state, error: action.message };

    case "event": {
      const e = action.event;

      if (e.type === "message.created") {
        // 已存在则不重复插入（重连重放同一个 seq 时）
        if (state.messages.some((m) => m.id === e.message.id)) return state;
        return {
          ...state,
          messages: [
            ...state.messages,
            {
              id: e.message.id,
              sessionId: e.message.sessionId,
              role: e.message.role,
              createdAt: e.message.createdAt,
              parts: e.message.parts.map((p) => ({ id: p.id, kind: p.kind, content: p.content })),
            },
          ],
        };
      }

      if (e.type === "message.part.delta") {
        const target = state.messages.find((m) => m.id === e.messageId);
        return {
          ...state,
          // 只有助手消息才进入"流式中"状态（用户消息不会收到 delta）
          streamingId: target?.role === "assistant" ? e.messageId : state.streamingId,
          messages: state.messages.map((m) => {
            if (m.id !== e.messageId) return m;
            const existing = m.parts.find((p) => p.id === e.partId);
            if (existing) {
              return {
                ...m,
                parts: m.parts.map((p) => (p.id === e.partId ? { ...p, content: p.content + e.delta } : p)),
              };
            }
            return { ...m, parts: [...m.parts, { id: e.partId, kind: e.kind, content: e.delta }] };
          }),
        };
      }

      if (e.type === "message.completed") {
        return { ...state, streamingId: state.streamingId === e.messageId ? null : state.streamingId };
      }

      if (e.type === "error") {
        return { ...state, error: e.message, streamingId: null };
      }

      return state;
    }

    default:
      return state;
  }
}

/** 一条消息里可展示的文本（把 text 片段拼起来，忽略 reasoning） */
export function messageText(message: MessageView): string {
  return message.parts
    .filter((p) => p.kind === "text")
    .map((p) => p.content)
    .join("");
}

/** 是否有可展示的推理过程 */
export function messageReasoning(message: MessageView): string {
  return message.parts
    .filter((p) => p.kind === "reasoning")
    .map((p) => p.content)
    .join("");
}
