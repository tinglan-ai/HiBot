import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentPolicy, NO_POLICY, POLICY_FILE_NAME, type BudgetSettings } from "@hibot/protocol";
import { tierRank, type PermissionTier } from "@hibot/tools";
import type { Logger } from "./logger.js";

/**
 * 公司策略的读取（M4）。
 *
 * **每次判定现读，不缓存**：唯一要求是"策略变更 1 分钟内生效"，而现读天然满足
 * （改完下一次工具调用就按新的走）。文件只有几百字节，OS 缓存兜底，不值得为它引入
 * 一个带失效逻辑的缓存——那种缓存最容易出现的 bug 是"改了不生效"，正好是要避免的那件事。
 */
export function readPolicy(dataDir: string, logger?: Logger): AgentPolicy {
  const path = join(dataDir, POLICY_FILE_NAME);
  if (!existsSync(path)) return NO_POLICY;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    // 坏文件**不能**当成"没有策略"：那等于公司的禁令因为一个逗号写错就失效了
    const detail = error instanceof Error ? error.message : String(error);
    return lockDown(`策略文件不是合法 JSON（${path}）：${detail}`, logger);
  }

  const parsed = AgentPolicy.safeParse({ ...(raw as object), locked: true, error: null });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => issue.path.join(".") || "(根)").join("、");
    return lockDown(`策略文件格式不对（${path}）：${issues}`, logger);
  }
  return parsed.data;
}

/**
 * 读不出策略时锁成只读。
 *
 * 为什么是"只读"而不是"禁用一切"：只读仍然能看会话、能查历史，用户不会以为应用坏了；
 * 而不能执行任何工具，公司最担心的那件事（拿公司的机器跑没批准的东西）已经被挡住。
 */
function lockDown(reason: string, logger?: Logger): AgentPolicy {
  logger?.warn("公司策略文件读不出来，先锁成只读", { detail: reason });
  return { ...NO_POLICY, locked: true, tierCeiling: "readonly", error: reason };
}

/** 工具是不是被公司策略禁用了 */
export function isToolDisabled(policy: AgentPolicy, toolName: string): boolean {
  return policy.disabledTools.includes(toolName);
}

/** 模型是不是在白名单里（空名单 = 不限制） */
export function isModelAllowed(policy: AgentPolicy, model: string): boolean {
  return policy.modelAllowlist.length === 0 || policy.modelAllowlist.includes(model);
}

/** 两个上限取更小的那个；都没设（或都是坏值）就是不限 */
function tighter(a: number | null, b: number | null): number | null {
  const values = [a, b].filter((value): value is number => typeof value === "number" && value > 0);
  return values.length === 0 ? null : Math.min(...values);
}

/**
 * 用户自己设的预算上限与公司策略取**更严**的那个。
 *
 * 三个维度各比各的：公司限了"每天 10 万 token"、用户限了"每天 $2"，
 * 两条都生效——取"最小值"而不是"整份替换"，否则公司的额度会因为用户自己设了一条
 * 松的而被顶掉。
 */
export function tighterBudget(user: BudgetSettings, cap: AgentPolicy["budgetCap"]): BudgetSettings {
  if (cap === null) return user;
  return {
    ...user,
    limits: {
      dailyTokens: tighter(user.limits.dailyTokens, cap.dailyTokens),
      dailyUsd: tighter(user.limits.dailyUsd, cap.dailyUsd),
      taskTokens: tighter(user.limits.taskTokens, cap.taskTokens),
    },
  };
}

/** 两个档位取更严的那个（策略只能收紧，不能放宽） */
export function stricterTier(a: PermissionTier, b: PermissionTier | null): PermissionTier {
  if (b === null) return a;
  return tierRank(a) <= tierRank(b) ? a : b;
}
