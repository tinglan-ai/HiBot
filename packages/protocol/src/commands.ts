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
});
export type SendMessageResult = z.infer<typeof SendMessageResult>;

/**
 * 中断当前回合（《06-RPC》§2 的 /v1/sessions/:id/interrupt）。
 * 幂等：没有回合在跑时返回 aborted=false，不报错。
 */
export const InterruptResult = z.object({
  aborted: z.boolean(),
});
export type InterruptResult = z.infer<typeof InterruptResult>;

/** 审批决定。决定后宿主恢复挂起的工具调用（《10-架构/04》§4.4）。 */
export const DecideApprovalInput = z.object({
  /** once = 只批这一次；always = 批准并记住（按 grantScope）；deny = 拒绝 */
  decision: z.enum(["once", "always", "deny"]),
});
export type DecideApprovalInput = z.infer<typeof DecideApprovalInput>;
