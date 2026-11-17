import {
  formatBudgetUsd,
  formatUsageTokens,
  type BudgetAction,
  type BudgetLimits,
  type BudgetSettings,
  type BudgetStatus,
} from "@hibot/protocol";
import type { UsageRepo } from "./usage.js";

/**
 * 预算判定（M3「可靠」：钱不能悄悄花超）。
 *
 * 纯函数 + 一个薄薄的门（createBudgetGate）：判定逻辑被单测钉死，宿主只负责把
 * "今天用了多少、上限是多少、这个任务花了多少"三个数字喂进来。
 */

/** 80% 提醒的界线：这是"该停了"之前的最后一次提醒，100% 才踩刹车就太晚了 */
const WARN_RATIO = 0.8;

export interface EvaluateBudgetInput {
  used: { tokens: number; usd: number };
  limits: BudgetLimits;
  action: BudgetAction;
  /** 在跑的那个后台任务的累计用量；没有任务在跑时不传（单任务上限就不参与判定） */
  taskUsage?: { tokens: number };
}

/**
 * 只有正的有限数才算"设了上限"。
 *
 * 0 / 负数 / NaN / null 一律退化成不限：读坏一个配置文件、或者旧版本写进来一个 0，
 * 都不该让用户的下一句话被拦住。除零也在这里断掉——分母是它，比值就不会是 Infinity。
 */
function effectiveLimit(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** 已用量同样只认正的有限数；坏值当 0（宁可少算，也别凭空造一个"已超支"） */
function safeAmount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 判断现在的水位。
 *
 * 三个维度（今天 token / 今天花费 / 单任务 token）各算一次"用掉的比例"，取**最高的
 * 那一档**：先撞线的那条决定结论。这样"token 用了 30% 但钱已经用了 95%"不会被
 * 平均成一个看起来没事的数字——用户超支的那一项才是他需要知道的。
 */
export function evaluateBudget(input: EvaluateBudgetInput): BudgetStatus {
  const usedTokens = safeAmount(input.used.tokens);
  const usedUsd = safeAmount(input.used.usd);
  const dailyTokens = effectiveLimit(input.limits.dailyTokens);
  const dailyUsd = effectiveLimit(input.limits.dailyUsd);
  const taskTokens = effectiveLimit(input.limits.taskTokens);
  // 没有任务在跑时 taskUsage 是 undefined：单任务上限退出判定，不能拿今天的总用量去比它
  const usedTaskTokens = input.taskUsage === undefined ? null : safeAmount(input.taskUsage.tokens);

  const ratios: Array<{ hit: Exclude<BudgetStatus["hit"], null>; ratio: number }> = [];
  if (dailyTokens !== null) ratios.push({ hit: "tokens", ratio: usedTokens / dailyTokens });
  if (dailyUsd !== null) ratios.push({ hit: "usd", ratio: usedUsd / dailyUsd });
  if (taskTokens !== null && usedTaskTokens !== null) {
    ratios.push({ hit: "task", ratio: usedTaskTokens / taskTokens });
  }

  // 平手时保留先出现的那一维（token 在前）：判定要可预测，别让浮点相等时的顺序随机
  let highest = 0;
  let hit: BudgetStatus["hit"] = null;
  for (const item of ratios) {
    if (item.ratio > highest) {
      highest = item.ratio;
      hit = item.hit;
    }
  }

  const level: BudgetStatus["level"] =
    ratios.length === 0
      ? "none"
      : highest >= 1
        ? input.action === "block"
          ? "blocked"
          : "warn100"
        : highest >= WARN_RATIO
          ? "warn80"
          : "none";

  return {
    period: "day",
    usedTokens,
    usedUsd,
    // 回的是"实际生效"的上限：坏值已经退化成 null，界面据此显示"不限"而不是一个假的 0
    limits: { dailyTokens, dailyUsd, taskTokens },
    action: input.action,
    level,
    // none 时没有撞线的维度；80% 以下也不该指着某一维说"就是它"
    hit: level === "none" ? null : hit,
  };
}

/**
 * 被拦住时给用户看的那句话。
 *
 * 三件事必须说全：撞的是哪条线（多少钱/多少 token）、上限是多少、"能怎么办"。
 * 只说"额度用完了"会让人以为坏了；不给出路的话，用户只能自己去翻设置。
 */
export function budgetBlockedMessage(status: BudgetStatus): string {
  const tail = "可以在设置 → 用量里调高，或者等到明天。";
  // 三种撞线各说各的数字：把 token 说成钱（或反过来）会让人去调错那一格
  if (status.hit === "task" && status.limits.taskTokens !== null) {
    return `这个任务的额度用完了（上限 ${formatUsageTokens(status.limits.taskTokens)} tokens）。${tail}`;
  }
  if (status.hit === "usd" && status.limits.dailyUsd !== null) {
    return `今天的额度用完了（约 ${formatBudgetUsd(status.usedUsd)} / 上限 ${formatBudgetUsd(status.limits.dailyUsd)}）。${tail}`;
  }
  if (status.limits.dailyTokens !== null) {
    return `今天的额度用完了（约 ${formatUsageTokens(status.usedTokens)} tokens / 上限 ${formatUsageTokens(status.limits.dailyTokens)} tokens）。${tail}`;
  }
  if (status.limits.dailyUsd !== null) {
    return `今天的额度用完了（约 ${formatBudgetUsd(status.usedUsd)} / 上限 ${formatBudgetUsd(status.limits.dailyUsd)}）。${tail}`;
  }
  return `今天的额度用完了。${tail}`;
}

/**
 * 被拦住的那一轮抛这个。
 *
 * 带上 status 是因为调用方（路由 / 日志）可能要分辨"是额度还是别的"；message 里
 * 已经是可以直接展示的中文，所以它会原样出现在错误条上。
 */
export class BudgetBlockedError extends Error {
  readonly code = "BUDGET_BLOCKED";
  constructor(readonly status: BudgetStatus) {
    super(budgetBlockedMessage(status));
    this.name = "BudgetBlockedError";
  }
}

/** 一个后台任务名下的累计 token；读失败按 0（统计读不出来不该把这一轮拦住） */
function tokensOfTask(usage: UsageRepo, taskId: string): number {
  try {
    return usage.listByTask(taskId).reduce((sum, row) => sum + safeAmount(row.totalTokens), 0);
  } catch {
    return 0;
  }
}

/**
 * 发请求前问一次的那个门（注入给 turn.ts 的 deps）。
 *
 * 每次现读设置文件而不是启动时读一次：用户把上限调高之后点「重新生成」要立刻按新
 * 上限走——让他重启应用才能生效，等于把这个设置做成了一次性开关。
 */
export function createBudgetGate(deps: {
  usage: UsageRepo;
  today: () => { tokens: number; usd: number };
  settings: () => BudgetSettings;
}): (taskId?: string) => BudgetStatus {
  return (taskId) => {
    const settings = deps.settings();
    return evaluateBudget({
      used: deps.today(),
      limits: settings.limits,
      action: settings.action,
      // 没起后台任务就不给 taskUsage：给了就等于拿今天的总量去比单任务上限
      ...(taskId === undefined ? {} : { taskUsage: { tokens: tokensOfTask(deps.usage, taskId) } }),
    });
  };
}
