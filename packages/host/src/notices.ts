import type { MessageRow } from "@hibot/store";
import type { EventBus } from "./events.js";
import type { MessagesRepo } from "./ports.js";

/**
 * 系统提示：会话里发生的"非某个人说的话"（加人、退群……）。
 *
 * 落成真正的消息而不是只发一帧事件：用户切走再切回、重启应用、导出记录时
 * 都要还能看到"小周是什么时候进群的"。只发事件的话这些地方全是空白。
 */
export function appendSystemMessage(
  deps: { messages: MessagesRepo; bus: EventBus },
  input: { sessionId: string; text: string },
): MessageRow {
  const { message } = deps.messages.append({ sessionId: input.sessionId, role: "system" });
  const part = deps.messages.appendPart({ messageId: message.id, kind: "text", content: input.text });
  deps.bus.emit({
    type: "message.created",
    sessionId: input.sessionId,
    message: {
      id: message.id,
      sessionId: input.sessionId,
      role: "system",
      // 系统提示没有作者：界面上不能署成某只 Bot 说的
      authorAgentId: null,
      createdAt: message.createdAt,
      parts: [{ id: part.id, kind: "text", content: part.content }],
    },
  });
  return message;
}
