import { z } from "zod";

/**
 * 错误码。一旦发布不得改名——UI 依赖它做分支与本地化。
 * 新增时同步更新 `problemTitles`。
 */
export const ErrorCode = z.enum([
  "VALIDATION_FAILED",
  "UNAUTHORIZED",
  "FORBIDDEN_ORIGIN",
  /** Bot 已归档：它名下的对话要恢复之后才读得到 */
  "AGENT_ARCHIVED",
  "NOT_FOUND",
  "CONFLICT",
  "APPROVAL_EXPIRED",
  "APPROVAL_ALREADY_DECIDED",
  "BUDGET_EXHAUSTED",
  "MODEL_RATE_LIMITED",
  "MODEL_UNAVAILABLE",
  "MODEL_GATEWAY_FAILED",
  "MODEL_NOT_CONFIGURED",
  "TOOL_TIMEOUT",
  "TASK_NOT_RESUMABLE",
  "INTERNAL",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** 面向用户的中文标题。detail 由调用方补充。 */
export const problemTitles: Record<ErrorCode, string> = {
  VALIDATION_FAILED: "请求有误",
  UNAUTHORIZED: "未授权",
  FORBIDDEN_ORIGIN: "来源不被允许",
  AGENT_ARCHIVED: "这只同事已归档",
  NOT_FOUND: "找不到",
  CONFLICT: "数据已变化",
  APPROVAL_EXPIRED: "审批已过期",
  APPROVAL_ALREADY_DECIDED: "这条审批已经处理过了",
  BUDGET_EXHAUSTED: "预算用完了",
  MODEL_RATE_LIMITED: "模型服务繁忙",
  MODEL_UNAVAILABLE: "模型服务不可用",
  MODEL_GATEWAY_FAILED: "网关请求失败",
  MODEL_NOT_CONFIGURED: "还没配置模型",
  TOOL_TIMEOUT: "操作超时",
  TASK_NOT_RESUMABLE: "这个任务无法继续",
  INTERNAL: "出了点问题",
};

/**
 * RFC 9457 Problem Details。
 * title / detail 必须是能直接展示给用户的中文；内部异常栈只进日志。
 */
export const Problem = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: ErrorCode,
  retryable: z.boolean(),
  context: z.record(z.string(), z.unknown()).optional(),
});
export type Problem = z.infer<typeof Problem>;

export const httpStatusFor: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN_ORIGIN: 403,
  AGENT_ARCHIVED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  APPROVAL_EXPIRED: 409,
  APPROVAL_ALREADY_DECIDED: 409,
  BUDGET_EXHAUSTED: 402,
  MODEL_RATE_LIMITED: 429,
  MODEL_UNAVAILABLE: 503,
  // 宿主代访上游网关失败：502 表示"网关那侧出错"，与模型对话的 503 区分开
  MODEL_GATEWAY_FAILED: 502,
  MODEL_NOT_CONFIGURED: 409,
  TOOL_TIMEOUT: 504,
  TASK_NOT_RESUMABLE: 409,
  INTERNAL: 500,
};

export function makeProblem(
  code: ErrorCode,
  opts: { detail?: string; retryable?: boolean; context?: Record<string, unknown> } = {},
): Problem {
  return {
    type: `https://hibot.dev/errors/${code.toLowerCase().replaceAll("_", "-")}`,
    title: problemTitles[code],
    status: httpStatusFor[code],
    detail: opts.detail ?? problemTitles[code],
    code,
    retryable: opts.retryable ?? code === "MODEL_RATE_LIMITED",
    ...(opts.context ? { context: opts.context } : {}),
  };
}
