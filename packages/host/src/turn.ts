import type { LlmProvider } from "@hibot/llm";
import type { MessagesRepo, SessionsRepo } from "./ports.js";
import type { EventBus } from "./events.js";

export interface RunTurnInput {
  sessionId: string;
  userText: string;
  clientMessageId: string;
  provider: LlmProvider;
  model: string;
  systemPrompt?: string;
  historyLimit?: number;
}

export interface RunTurnDeps {
  sessions: SessionsRepo;
  messages: MessagesRepo;
  bus: EventBus;
}

/**
 * 执行一次对话回合。
 *
 * 顺序很重要（这是"崩溃后能恢复"的基础）：
 * 1. 先落库用户消息（幂等）→ 发 message.created
 * 2. 再落库助手消息骨架 → 发 message.created
 * 3. 流式过程中：每个 delta 同时写库 + 发事件（写库在前，保证 UI 看到的都能查到）
 * 4. 结束时发 message.completed，带 usage
 */
export async function runTurn(
  deps: RunTurnDeps,
  input: RunTurnInput,
): Promise<{ assistantMessageId: string }> {
  const { sessions, messages, bus } = deps;

  const { message: userMessage, created } = messages.append({
    sessionId: input.sessionId,
    role: "user",
    clientMessageId: input.clientMessageId,
  });
  if (created) {
    const userPart = messages.appendPart({
      messageId: userMessage.id,
      kind: "text",
      content: input.userText,
    });
    bus.emit({
      type: "message.created",
      sessionId: input.sessionId,
      message: {
        id: userMessage.id,
        sessionId: input.sessionId,
        role: "user",
        createdAt: userMessage.createdAt,
        parts: [{ id: userPart.id, kind: "text", content: userPart.content }],
      },
    });
  }

  const assistant = messages.append({ sessionId: input.sessionId, role: "assistant" }).message;
  bus.emit({
    type: "message.created",
    sessionId: input.sessionId,
    message: {
      id: assistant.id,
      sessionId: input.sessionId,
      role: "assistant",
      createdAt: assistant.createdAt,
      parts: [],
    },
  });

  // 组装上下文：系统提示 + 最近历史（含刚写入的用户消息）
  const history = messages.listBySession(input.sessionId, input.historyLimit ?? 30);
  const chatMessages = [
    ...(input.systemPrompt ? [{ role: "system" as const, content: input.systemPrompt }] : []),
    ...history.map((m) => ({
      role: m.role,
      content: m.parts.map((p) => p.content).join(""),
    })),
  ].filter((m) => m.content.length > 0);

  let textPartId: string | null = null;
  let reasoningPartId: string | null = null;
  let usage: { inputTokens: number; outputTokens: number; cachedTokens?: number } | null = null;

  for await (const event of input.provider.chat({ model: input.model, messages: chatMessages })) {
    switch (event.type) {
      case "text_delta": {
        if (!textPartId) {
          const part = messages.appendPart({ messageId: assistant.id, kind: "text" });
          textPartId = part.id;
        }
        messages.appendToPart(textPartId, event.text);
        bus.emit({
          type: "message.part.delta",
          sessionId: input.sessionId,
          messageId: assistant.id,
          partId: textPartId,
          kind: "text",
          delta: event.text,
        });
        break;
      }
      case "reasoning_delta": {
        if (!reasoningPartId) {
          const part = messages.appendPart({ messageId: assistant.id, kind: "reasoning" });
          reasoningPartId = part.id;
        }
        messages.appendToPart(reasoningPartId, event.text);
        bus.emit({
          type: "message.part.delta",
          sessionId: input.sessionId,
          messageId: assistant.id,
          partId: reasoningPartId,
          kind: "reasoning",
          delta: event.text,
        });
        break;
      }
      case "usage":
        usage = {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          ...(event.cachedTokens !== undefined ? { cachedTokens: event.cachedTokens } : {}),
        };
        break;
      case "error":
        bus.emit({
          type: "error",
          code: event.code,
          message: event.message,
          retryable: event.retryable,
        });
        break;
      case "done":
        break;
      default:
        // tool_call_* 留给下一步（工具系统）
        break;
    }
  }

  if (textPartId) {
    bus.emit({
      type: "message.part.completed",
      sessionId: input.sessionId,
      messageId: assistant.id,
      partId: textPartId,
      kind: "text",
    });
  }
  bus.emit({
    type: "message.completed",
    sessionId: input.sessionId,
    messageId: assistant.id,
    usage,
  });
  sessions.touch(input.sessionId);

  return { assistantMessageId: assistant.id };
}
