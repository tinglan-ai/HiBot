import { z } from "zod";

export const HealthResponse = z.object({
  status: z.literal("ok"),
  version: z.string(),
  dbVersion: z.number().int(),
  uptimeMs: z.number().int().nonnegative(),
  protocolVersion: z.number().int(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

export const CreateSessionInput = z.object({
  agentId: z.string().min(1),
  title: z.string().max(200).optional(),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInput>;

export const SessionSummary = z.object({
  id: z.string(),
  agentId: z.string(),
  title: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const SendMessageInput = z.object({
  sessionId: z.string().min(1),
  text: z.string().min(1).max(200_000),
  /** 客户端生成的幂等键；同一 key 重复提交返回首次结果 */
  clientMessageId: z.string().min(1).max(100),
});
export type SendMessageInput = z.infer<typeof SendMessageInput>;

export const SendMessageResult = z.object({
  messageId: z.string(),
  turnId: z.string(),
});
export type SendMessageResult = z.infer<typeof SendMessageResult>;
