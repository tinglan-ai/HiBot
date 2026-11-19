/**
 * 预算与超额处理（M3「可靠」）。
 *
 * 本轮新建的接缝：类型与默认值先定死，路由与界面由预算这一支在各自文件里补齐。
 * 这里只放"跨进程共享的形状"，不放任何运行时依赖。
 */

/** 预算周期。先只做"按天"，按月要等"这个 Bot 一个月给多少"的产品决定 */
export type BudgetPeriod = "day";

export interface BudgetLimits {
  /** 单日 token 上限；null = 不限 */
  dailyTokens: number | null;
  /** 单日估算花费上限（USD）；null = 不限 */
  dailyUsd: number | null;
  /** 单个后台任务的 token 上限；null = 不限。防的是"一条命令跑一夜烧掉一个月" */
  taskTokens: number | null;
}

export const DEFAULT_BUDGET_LIMITS: BudgetLimits = {
  dailyTokens: null,
  dailyUsd: null,
  taskTokens: null,
};

/** 超限时的态度：提醒（继续跑）/ 拦住（这一轮不发请求） */
export type BudgetAction = "warn" | "block";

export interface BudgetSettings {
  limits: BudgetLimits;
  /** 达到上限时怎么办。默认拦住：钱花超了不该等用户发现 */
  action: BudgetAction;
}

export const DEFAULT_BUDGET_SETTINGS: BudgetSettings = {
  limits: DEFAULT_BUDGET_LIMITS,
  action: "block",
};

/** 用量水位。level 供界面直接用，不用自己再算一遍 */
export interface BudgetStatus {
  period: BudgetPeriod;
  /** 当日已用 */
  usedTokens: number;
  usedUsd: number;
  limits: BudgetLimits;
  action: BudgetAction;
  /** none = 宽松；warn80 / warn100 = 该提醒了；blocked = 已经被拦住 */
  level: "none" | "warn80" | "warn100" | "blocked";
  /** 哪个维度先撞线；none 时是 null */
  hit: "tokens" | "usd" | "task" | null;
}

/**
 * 额度短语与金额口径搬到了 ./pure.ts（那里不引 zod，渲染器从子路径拿）；re-export 保持宿主侧不变。
 */
export { BUDGET_BLOCKED_MARKER, formatBudgetUsd, parseBudgetLimitField } from "./pure.js";
export type { BudgetLimitField } from "./pure.js";
