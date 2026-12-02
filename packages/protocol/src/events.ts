import { z } from "zod";
import { MessageDelegation } from "./sessions.js";

/**
 * 事件信封。SSE 的 `id` = seq（全局单调），`event` = type。
 */
const envelope = {
  /** 全局单调递增，用于 Last-Event-ID 续传 */
  seq: z.number().int().nonnegative(),
  /** epoch ms */
  at: z.number().int().nonnegative(),
};

const partKind = z.enum(["text", "reasoning", "tool_call", "attachment", "compaction"]);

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
    /**
     * assistant 消息的作者。群聊里不给这个，界面上就是几个没有名字的气泡，
     * 用户分不清"是张三还是李四在回我"；用户消息与升级前的历史消息为 null。
     */
    authorAgentId: z.string().nullable(),
    /**
     * 被同事委派时才有。界面在消息刚创建时就要能画出"由 X 委派"，
     * 不能等历史重拉——群聊里那条回复可能就是整轮里唯一的产出。
     */
    delegation: MessageDelegation.nullable().optional(),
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

/** 已落库片段的全量替换，客户端无需重拉会话。 */
export const MessagePartUpdated = z.object({
  ...envelope,
  type: z.literal("message.part.updated"),
  sessionId: z.string(),
  messageId: z.string(),
  partId: z.string(),
  kind: partKind,
  content: z.string(),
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
  /**
   * 这条回复被模型的最大长度上限截断了（网关回 finish_reason=length）。
   *
   * 可选、缺省即 false：旧宿主不报这个字段，界面不能因为少一个字段就崩，
   * 也不能把"没报"当成"正常结束"以外的东西——它只是多一行提示，不改变消息本身。
   */
  truncated: z.boolean().optional(),
});

/**
 * 某只 Bot 正在组织回复（active=true）或这一轮已经结束（active=false）。
 *
 * 群聊里一轮要按参与者串行跑，用户看到"没人说话"分不清是在想还是卡住了；
 * 结束帧必须覆盖成功、失败、中断三种收场，否则指示器会一直挂着。
 */
export const AgentTyping = z.object({
  ...envelope,
  type: z.literal("agent.typing"),
  sessionId: z.string(),
  agentId: z.string(),
  active: z.boolean(),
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

/** 工具调用开始。partId 指向承载这次调用的 tool_call 片段。 */
export const ToolCallStarted = z.object({
  ...envelope,
  type: z.literal("tool.call.started"),
  sessionId: z.string(),
  messageId: z.string(),
  partId: z.string(),
  toolName: z.string(),
  /** 给人看的一句话摘要，不含完整参数 */
  argsPreview: z.string().max(500),
  /**
   * 这次调用属于哪一轮（B0 文件历史）。界面靠它找到「撤销这一轮」的对象。
   *
   * 可选而不是必填：升级前录制的 fixture 与老宿主都没有这个字段，缺了就当"这一轮
   * 不可撤销"——不给按钮，而不是给一个点了就报错的按钮。
   */
  runId: z.string().optional(),
});

/** 工具调用结束（含被拒、超时、失败）。 */
export const ToolCallFinished = z.object({
  ...envelope,
  type: z.literal("tool.call.finished"),
  sessionId: z.string(),
  messageId: z.string(),
  partId: z.string(),
  toolName: z.string(),
  /** 三态而不是布尔：用户拒绝 ≠ 执行失败，UI 要说清楚是哪一种 */
  status: z.enum(["ok", "error", "denied"]),
  /** 结果摘要，给 UI 展示；模型拿到的是完整内容，不在这里 */
  summary: z.string().max(500),
  truncated: z.boolean(),
  /** 与 started 同一个 run_id（B0）。老宿主不带 */
  runId: z.string().optional(),
  /**
   * 这一轮有没有可撤销的文件改动（宿主查 file_snapshots 得出）。
   *
   * **只在为 true 时界面才给「撤销这一轮」**：这个回合只读了文件、或者写入在审批处
   * 被拒，都不该出现一个点下去说"没有可撤销的改动"的按钮。
   */
  revertable: z.boolean().optional(),
});

/**
 * 需要用户批准。这是整个产品最关键的一条事件：
 * 没有它，工具就等于把用户的电脑交出去（《10-架构/04》§4）。
 */
export const ApprovalRequested = z.object({
  ...envelope,
  type: z.literal("approval.requested"),
  sessionId: z.string(),
  approvalId: z.string(),
  /**
   * 发起这次操作的 Bot 名字。
   *
   * 必填而不是可选：宿主一定有这只 Bot（会话就得有主 Bot），缺了只能是发的人写漏了。
   * 之前不带它，界面只能等重开会话、重新拉待办列表才显示「由「小周」发起」——
   * 而群聊里卡片刚弹出的那一刻，恰恰最需要先认出是谁要删东西。
   */
  agentName: z.string(),
  toolName: z.string(),
  /** 人类可读的操作描述："运行命令：rm -rf build" */
  description: z.string().max(500),
  /** 为什么触发审批："这条命令会递归删除" */
  reason: z.string().max(200),
  argsPreview: z.string().max(1000),
  /** 目标绝对路径，卡片要显示且可复制；没有路径参数时为 null */
  targetPath: z.string().max(1000).nullable(),
  /** 影响面文案：用户点允许前必须知道后果。run_command 会拼绝对 cwd，留足长度 */
  impact: z.string().max(1000),
  /** 删除 / 命令 / 密钥文件 / 系统目录 */
  highRisk: z.boolean(),
  /** 允许"记住"的粒度；null = 不提供记住按钮（密钥/递归删除/系统目录） */
  grantScope: z.enum(["exact_args", "command_text", "path", "host"]).nullable(),
  expiresAt: z.number().int(),
  /**
   * 这条审批属于后台回合（定时规则、重启后补跑）：等 12 小时，临近过期要提醒（A4）。
   *
   * 会话底部那张卡就是靠它知道"这一张要不要说今晚不处理会失效"；
   * 不传的旧宿主按交互回合处理。
   */
  background: z.boolean().optional(),
});

/** 审批有了结果。 */
export const ApprovalResolved = z.object({
  ...envelope,
  type: z.literal("approval.resolved"),
  sessionId: z.string(),
  approvalId: z.string(),
  /**
   * revoked = 用户批准了，但执行前的复核没过，操作一次都没有执行（A2）。
   *
   * 它不是用户做出的一个决定，所以事件里必须带上原因：卡片会在收到这一帧后消失，
   * 而「复核未通过」这四个字本身说明不了是哪条规则变了。
   */
  decision: z.enum(["once", "task", "always", "deny", "revoked"]),
  /** 复核没过的原因（只有 revoked 带），与库里 revoked_reason 同一句话 */
  reason: z.string().max(200).optional(),
});

export const DomainEvent = z.discriminatedUnion("type", [
  MessageCreated,
  MessagePartDelta,
  MessagePartCompleted,
  MessagePartUpdated,
  MessageCompleted,
  ToolCallStarted,
  ToolCallFinished,
  ApprovalRequested,
  ApprovalResolved,
  AgentTyping,
  HealthWarn,
  StreamError,
]);
export type DomainEvent = z.infer<typeof DomainEvent>;

/** SSE 心跳（不是领域事件，客户端忽略） */
export const HEARTBEAT = "heartbeat" as const;
