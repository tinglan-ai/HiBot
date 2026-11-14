import { z } from "zod";

/**
 * 事件信封。SSE 的 `id` = seq（全局单调），`event` = type。
 */
const envelope = {
  /** 全局单调递增，用于 Last-Event-ID 续传 */
  seq: z.number().int().nonnegative(),
  /** epoch ms */
  at: z.number().int().nonnegative(),
};

const partKind = z.enum(["text", "reasoning", "tool_call", "attachment"]);

export const MessagePartDelta = z.object({
  ...envelope,
  type: z.literal("message.part.delta"),
  sessionId: z.string(),
  messageId: z.string(),
  partId: z.string(),
  kind: partKind,
  delta: z.string(),
});

export const MessageCreated = z.object({
  ...envelope,
  type: z.literal("message.created"),
  sessionId: z.string(),
  message: z.object({
    id: z.string(),
    sessionId: z.string(),
    role: z.enum(["user", "assistant", "system"]),
    createdAt: z.number().int(),
    /**
     * 创建时就已存在的片段。
     *
     * 为什么带上：用户消息在服务端一次性成形（不会再有 delta），
     * 如果只在 delta 里建片段，渲染器就永远看不到用户自己发的那句话。
     * 助手消息这里通常是空数组，靠后续 delta 填充。
     */
    parts: z.array(
      z.object({
        id: z.string(),
        kind: partKind,
        content: z.string(),
      }),
    ),
  }),
});

export const MessagePartCompleted = z.object({
  ...envelope,
  type: z.literal("message.part.completed"),
  sessionId: z.string(),
  messageId: z.string(),
  partId: z.string(),
  kind: partKind,
});

export const MessageCompleted = z.object({
  ...envelope,
  type: z.literal("message.completed"),
  sessionId: z.string(),
  messageId: z.string(),
  /** 本次回合的用量（可为空：模型未返回 usage 时） */
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cachedTokens: z.number().int().nonnegative().optional(),
    })
    .nullable(),
});

export const HealthWarn = z.object({
  ...envelope,
  type: z.literal("health.warning"),
  code: z.string(),
  message: z.string(),
});

export const StreamError = z.object({
  ...envelope,
  type: z.literal("error"),
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
});

export const DomainEvent = z.discriminatedUnion("type", [
  MessageCreated,
  MessagePartDelta,
  MessagePartCompleted,
  MessageCompleted,
  HealthWarn,
  StreamError,
]);
export type DomainEvent = z.infer<typeof DomainEvent>;

/** SSE 心跳（不是领域事件，客户端忽略） */
export const HEARTBEAT = "heartbeat" as const;
