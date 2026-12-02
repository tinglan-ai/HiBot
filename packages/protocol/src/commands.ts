import { z } from "zod";

export const HealthResponse = z.object({
  status: z.literal("ok"),
  version: z.string(),
  dbVersion: z.number().int(),
  uptimeMs: z.number().int().nonnegative(),
  protocolVersion: z.number().int(),
  /**
   * 全文搜索走的是哪条路。
   *
   * 可选而不是必填：老宿主不报这个字段，新界面不该因此读不出健康状态。
   * 报出来的意义是"能不能信这个搜索是索引级的"——某些 SQLite 构建没有 FTS5，
   * 那时退化成 LIKE 全表扫，10 万条之后会明显变慢，用户与我们都该知道现在处在哪一种。
   */
  search: z.enum(["fts5", "like"]).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

export const CreateSessionInput = z.object({
  agentId: z.string().min(1),
  title: z.string().max(200).optional(),
  /**
   * 群聊的参与者（不含主 Bot 也行，主 Bot 会自动加进去）。
   * 上限 12：再多一个群就是"一场会"，每个 Bot 都要跑一轮，钱和时间都按人数乘。
   */
  participantIds: z.array(z.string().min(1)).max(12).optional(),
});
export type CreateSessionInput = z.infer<typeof CreateSessionInput>;

export const SessionSummary = z.object({
  id: z.string(),
  agentId: z.string(),
  title: z.string().nullable(),
  /** 参与者（含主 Bot），主 Bot 排第一；单聊只有一个。界面靠长度区分群聊 */
  participants: z.array(z.string()),
  /**
   * 群里"没点名时谁来回答"。
   *
   * all = 全员依次回（默认，与升级前行为一致）；primary = 只有主 Bot 回。
   * 可选：老宿主不报这个字段，界面按 all 处理。
   */
  replyPolicy: z.enum(["all", "primary"]).optional(),
  /**
   * 一句话摘要（《10-架构/03》§5.1 的"短期记忆"）。
   *
   * 可选：老宿主不报这个字段；null = 这一轮太短、还没生成过。
   * 界面用 `sessionSummaryText` 做运行时收窄，所以类型弱一点也不会显示成假的空。
   */
  summary: z.string().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

/**
 * 改会话：标题、群聊回复策略。
 *
 * 两项都可选，但至少要有一项——空 PATCH 不该被当成"改成功了"。
 * 标题仍用 RenameSessionInput 的规则（trim 后 1-100），这里不重复实现。
 */
export const UpdateSessionInput = z
  .object({
    title: z.string().trim().min(1).max(100).optional(),
    replyPolicy: z.enum(["all", "primary"]).optional(),
  })
  .refine((value) => value.title !== undefined || value.replyPolicy !== undefined, {
    message: "至少要改一项。",
  });
export type UpdateSessionInput = z.infer<typeof UpdateSessionInput>;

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

/** 往群聊里加人。上限 12（连同主 Bot）由路由层按现有参与者数校验，这里只管"加谁"。 */
export const AddParticipantInput = z.object({ agentId: z.string().min(1) });
export type AddParticipantInput = z.infer<typeof AddParticipantInput>;

/** 审批决定。决定后宿主恢复挂起的工具调用（《10-架构/04》§4.4）。 */
export const DecideApprovalInput = z.object({
  /** once = 只批这一次；task = 仅当前 run；always = 按 grantScope 记住；deny = 拒绝 */
  decision: z.enum(["once", "task", "always", "deny"]),
});
export type DecideApprovalInput = z.infer<typeof DecideApprovalInput>;
