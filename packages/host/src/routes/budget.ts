import { Hono } from "hono";
import {
  DEFAULT_BUDGET_SETTINGS,
  makeProblem,
  type BudgetLimits,
  type BudgetSettings,
  type BudgetStatus,
} from "@hibot/protocol";
import { join } from "node:path";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { evaluateBudget } from "../budget.js";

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
 * 文件里的一格上限：只认正的有限数，其余（含 0）退化成"不限"。
 *
 * 提到模块级而不是放在 readBudgetSettings 里：它不捕获任何外层变量，
 * 每次读配置重建一个函数只是噪音。
 */
function readLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 读预算设置。
 *
 * 坏 JSON / 坏字段一律退回默认值（不限）：读不出来时"不拦"比"拦错"好——
 * 一个损坏的配置文件不该让用户的对话直接失败。
 */
export function readBudgetSettings(dataDir: string): BudgetSettings {
  try {
    const raw: unknown = JSON.parse(readFileSync(budgetSettingsPath(dataDir), "utf8"));
    if (typeof raw !== "object" || raw === null) return DEFAULT_BUDGET_SETTINGS;
    const record = raw as Record<string, unknown>;
    const limits = (record["limits"] ?? {}) as Record<string, unknown>;
    return {
      limits: {
        dailyTokens: readLimit(limits["dailyTokens"]),
        dailyUsd: readLimit(limits["dailyUsd"]),
        taskTokens: readLimit(limits["taskTokens"]),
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

/**
 * PUT 里的一格上限。
 *
 * 不传 / null = 这一项不限：默认必须是不限，不能让用户被一个他没填过的上限拦住。
 */
function parseLimitInput(
  value: unknown,
  label: string,
): { ok: true; value: number | null } | { ok: false; detail: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, detail: `${label}要填数字，不限就留空。` };
  }
  if (value <= 0) return { ok: false, detail: `${label}要大于 0；不想限制就留空。` };
  return { ok: true, value };
}

/**
 * PUT 的入参校验。
 *
 * 这是信任边界：负数、NaN、字符串、"unlimited" 这类东西一步都不许进 budget.json。
 * 一个 NaN 上限算出来的比值是 NaN，判定会退化成"没设上限"——用户以为设了一道闸，
 * 实际上闸门从那一刻起就没关过。所以这里宁可变 400 让他改，也不静默吞掉。
 */
function parseBudgetSettings(
  raw: unknown,
): { ok: true; settings: BudgetSettings } | { ok: false; detail: string } {
  if (typeof raw !== "object" || raw === null) return { ok: false, detail: "要给出预算设置。" };
  const record = raw as Record<string, unknown>;
  const action = record["action"];
  if (action !== "warn" && action !== "block") {
    return { ok: false, detail: "超限行为只能是 block（拦住）或 warn（只提醒）。" };
  }
  const limitsRaw = (record["limits"] ?? {}) as Record<string, unknown>;
  const dailyTokens = parseLimitInput(limitsRaw["dailyTokens"], "每天的 token 上限");
  if (!dailyTokens.ok) return dailyTokens;
  const dailyUsd = parseLimitInput(limitsRaw["dailyUsd"], "每天的花费上限");
  if (!dailyUsd.ok) return dailyUsd;
  const taskTokens = parseLimitInput(limitsRaw["taskTokens"], "单任务的 token 上限");
  if (!taskTokens.ok) return taskTokens;
  const limits: BudgetLimits = {
    dailyTokens: dailyTokens.value,
    dailyUsd: dailyUsd.value,
    taskTokens: taskTokens.value,
  };
  return { ok: true, settings: { limits, action } };
}

export function createBudgetRoutes(deps: BudgetRouteDeps): Hono {
  const routes = new Hono();

  /**
   * 当前水位：设置 + 今日用量 → 判定。
   *
   * GET 与 PUT 返回同一个形状（BudgetStatus）：界面拿到哪个都能直接画，
   * 不用分辨"这是刚读的还是刚存的"。
   */
  function status(): BudgetStatus {
    const settings = readBudgetSettings(deps.dataDir);
    return evaluateBudget({ used: deps.todayUsage(), limits: settings.limits, action: settings.action });
  }

  /**
   * 读预算与水位。
   *
   * 从没设过预算时返回全"不限"，不是 404：这台机器上"没有上限"是一个合法状态，
   * 界面据此显示默认态，而不是先去分辨"接口挂了"和"你没设过"。
   */
  routes.get("/v1/budget", (c) => c.json(status()));

  /**
   * 保存预算。
   *
   * 保存后立刻按新上限重算一遍再返回：用户改完就能看到水位从 blocked 掉回 warn80，
   * 而不是关掉面板重开一次才知道有没有生效。
   */
  routes.put("/v1/budget", async (c) => {
    const parsed = parseBudgetSettings(await c.req.json().catch(() => null));
    if (!parsed.ok) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: parsed.detail }), 400);
    }
    writeBudgetSettings(deps.dataDir, parsed.settings);
    return c.json(status());
  });

  return routes;
}
