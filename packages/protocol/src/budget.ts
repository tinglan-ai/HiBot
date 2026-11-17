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
 * 额度用完时那条错误里的固定短语（M3「预算」）。
 *
 * 界面靠它认出"这一条是关于钱的"，在错误条上多挂一个「去调高」按钮。
 * 为什么是一个短语而不是错误码：渲染器拿到的只是一段文字——宿主统一把异常包成
 * 「回复失败：…」，HTTP 的 code 到不了 ErrorBar 那一层；短语则原样穿过这层包装。
 * 放在协议里，宿主与界面各写一遍的漂移就没有了。
 */
export const BUDGET_BLOCKED_MARKER = "额度用完了";

/**
 * 「限额」输入框里一格文本的解析结果。
 *
 * 空 = 不限。0 与负数算**非法**而不是"不许花"：输入框里出现 0 几乎总是"还没想好"
 * 的残留，把它当成"一分钱都不许花"会让用户下一句话莫名其妙被拦住，而界面上那格
 * 看起来还是空的意思。
 */
export type BudgetLimitField = { ok: true; value: number | null } | { ok: false; reason: string };

/**
 * 预算上限的金额口径。
 *
 * 最多 4 位小数：给 $0.01 用"到分"的格式会变成 $0.01，但给 $0.005 就成了 $0.00——
 * 那是在说"免费"，而用户明明设了一道很小的闸。宿主写错误文案、界面写提示条都用这一份。
 */
export function formatBudgetUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0";
  return `$${Math.round(usd * 1e4) / 1e4}`;
}

export function parseBudgetLimitField(text: string): BudgetLimitField {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, reason: "要填大于 0 的数字；不限就留空" };
  }
  return { ok: true, value };
}
