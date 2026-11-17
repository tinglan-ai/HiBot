import { Hono } from "hono";
import { DEFAULT_BUDGET_SETTINGS, type BudgetSettings } from "@hibot/protocol";
import { join } from "node:path";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";

/**
 * 预算相关路由（M3「可靠」）。
 *
 * 本轮新建的接缝：挂载点已经在 buildApp 里了，具体实现由预算这一支补在这个文件里。
 * 拆成独立文件的理由不是"好看"——app.ts 已经近三千行，三条支线同时往里加路由
 * 会互相冲突，而路由之间本来就不需要共享闭包里的任何临时状态。
 *
 * 依赖通过参数注入（路由只读仓储与配置，不自己造）。
 */
export interface BudgetRouteDeps {
  /** 数据目录：预算设置与其它本机配置放在一起 */
  dataDir: string;
  /** 当日用量（token 与估算美元）。由宿主侧按本地时区切日 */
  todayUsage(): { tokens: number; usd: number };
}

/** 预算设置文件。故意与 providers 配置分开：换网关不该顺手改掉花钱上限 */
export function budgetSettingsPath(dataDir: string): string {
  return join(dataDir, "budget.json");
}

/**
 * 读预算设置。
 *
 * 坏 JSON / 坏字段一律退回默认值（不限）：读不出来时"不拦"比"拦错"好——
 * 一个损坏的配置文件不该让用户的对话直接失败。
 */
/**
 * 只接受正数：0 与负数都当"没设"。
 *
 * 提到模块级而不是放在 readBudgetSettings 里：它不捕获任何外层变量，
 * 每次读配置重建一个函数只是噪音。
 */
function positiveOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function readBudgetSettings(dataDir: string): BudgetSettings {
  try {
    const raw: unknown = JSON.parse(readFileSync(budgetSettingsPath(dataDir), "utf8"));
    if (typeof raw !== "object" || raw === null) return DEFAULT_BUDGET_SETTINGS;
    const record = raw as Record<string, unknown>;
    const limits = (record["limits"] ?? {}) as Record<string, unknown>;
    return {
      limits: {
        dailyTokens: positiveOrNull(limits["dailyTokens"]),
        dailyUsd: positiveOrNull(limits["dailyUsd"]),
        taskTokens: positiveOrNull(limits["taskTokens"]),
      },
      action: record["action"] === "warn" ? "warn" : "block",
    };
  } catch {
    return DEFAULT_BUDGET_SETTINGS;
  }
}

/** 原子写：先写临时文件再 rename，中途被杀不会留下半个 JSON */
export function writeBudgetSettings(dataDir: string, next: BudgetSettings): void {
  mkdirSync(dataDir, { recursive: true });
  const target = budgetSettingsPath(dataDir);
  const temp = `${target}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2), "utf8");
  renameSync(temp, target);
}

export function createBudgetRoutes(deps: BudgetRouteDeps): Hono {
  const routes = new Hono();
  // 实现由预算支线补：GET /v1/budget 与 PUT /v1/budget
  void deps;
  return routes;
}
