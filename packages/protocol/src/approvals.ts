import { z } from "zod";

/**
 * 审批与授权的对外形状。
 *
 * 这两个东西界面要"事后管理"：待审批的能在这里批，已经批准的能撤销。
 * 以前审批卡只在当前会话底部出现，切走了就看不见——用户会怀疑"是不是有东西在等我"。
 */
export const ApprovalSummary = z.object({
  id: z.string(),
  sessionId: z.string(),
  /** 发起这次操作的 Bot。群聊里同一会话有多只 Bot，靠会话的主 Bot 推会推错人 */
  agentId: z.string().nullable(),
  toolName: z.string(),
  /** 人类可读："运行命令：rmdir /s /q build" */
  description: z.string(),
  /** 为什么要问："这条命令会递归删除" */
  reason: z.string(),
  argsPreview: z.string(),
  /**
   * 这次操作会动到的绝对路径（参数里的 path / cwd 解析而来）。
   *
   * 绝对路径才可复制、可核对：用户看到 "build" 没法判断是哪个 build。
   * 参数里没有路径（比如只读命令）时为 null，不编造。
   */
  targetPath: z.string().nullable(),
  /** 一句话说清后果："将删除该路径及其全部内容，无法撤销" */
  impact: z.string(),
  /** 删除 / 命令 / 密钥文件 / 系统目录：界面要标红 */
  highRisk: z.boolean(),
  grantScope: z.enum(["exact_args", "command_text", "path", "host"]).nullable(),
  /**
   * suspended = 回合已经挂起（宿主重启过），决定之后会从断点续跑。
   * 界面把它和 pending 一样放进「需要你」，但文案要区分：它不是"正在等你"，
   * 而是"停在这里等你"。
   *
   * revoked = 用户批准了，但执行前的复核没过（《10-架构/04》§7 红线 8），操作一次都没执行。
   * 这条是终态，也回答不了"我同意了没有"——界面必须把两件事都写出来（「已批准 · 复核未通过」）。
   */
  status: z.enum([
    "pending",
    "suspended",
    "approved_once",
    "approved_always",
    "approved_task",
    "denied",
    "expired",
    "revoked",
  ]),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  decidedAt: z.number().int().nullable(),
  /**
   * 发起这次操作的 Bot 名字。
   *
   * 已处理列表是跨会话的：只看到"运行命令：rmdir"，用户想不起是哪个 Bot 想干的。
   * 会话或 Bot 已被删时给 null，不编造。
   */
  agentName: z.string().nullable().optional(),
  /**
   * 启动恢复失败的原因（只有"已批准但未执行"的断点会带）。
   *
   * 这条审批已经是终态，不能再点"批准"，但操作确实没执行。不能装作它处理完了：
   * 待办列表把这个字段原样交给用户，说明该恢复 Bot / 补网关后重启。
   */
  resumeError: z.string().nullable().optional(),
  /**
   * 复核没过的原因（只有 revoked 会带）。
   *
   * 历史里必须能读到"为什么批准了却没执行"：只写「复核未通过」等于让用户自己去猜
   * 是文件被换掉了还是规则收紧了。
   */
  revokedReason: z.string().nullable().optional(),
  /**
   * 这条审批所属回合是不是后台发起的（定时规则、重启后补跑）。
   *
   * 后台回合的等待上限是 12 小时而不是 1 小时，界面靠它决定要不要说
   * 「今晚不处理它会失效」——不传/旧宿主按交互回合处理。
   */
  background: z.boolean().optional(),
});
export type ApprovalSummary = z.infer<typeof ApprovalSummary>;

/** 已记住的授权。用户批准过的每一条都要能看见、能撤销。 */
export const GrantSummary = z.object({
  /** 参数指纹，撤销时用它定位 */
  fingerprint: z.string(),
  toolName: z.string(),
  grantScope: z.enum(["exact_args", "command_text", "path", "host"]),
  /** 当初那次审批的描述，让用户认得出"这是哪一次" */
  description: z.string(),
  argsPreview: z.string(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
});
export type GrantSummary = z.infer<typeof GrantSummary>;
