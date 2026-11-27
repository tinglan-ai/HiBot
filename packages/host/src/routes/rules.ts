import { Hono } from "hono";
import {
  API_PREFIX,
  CreateRuleInput,
  RuleList,
  RuleRunResult,
  RuleSummary,
  UpdateRuleInput,
  makeProblem,
  type Rule,
} from "@hibot/protocol";
import type { RuleRow, RulesRepo } from "@hibot/store";
import { RuleScheduler, createScheduledTurn, type ScheduledTurnDeps } from "../rules.js";
import type { AgentsRepo, MessagesRepo, SessionsRepo } from "../ports.js";
import type { EventBus } from "../events.js";
import type { Logger } from "../logger.js";

/**
 * 定时规则的路由（PRD E7）。
 *
 * 这里只做三件事：校验、落库、重排。真正"到点起一个会话跑一轮"在 ../rules.ts 的调度器里，
 * 而"跑一轮"本身由 app.ts 注入——复用发消息那条链路（网关选择、公司策略、群聊语义、
 * 停止按钮都在那儿）。路由自己拼一套回合逻辑，第一次改协议就会跟主链路漂开。
 */
export interface RuleRouteDeps {
  rules: RulesRepo;
  /** 只用来校验"这个 Bot 还在不在"：挂到已归档 Bot 上的规则，到点必然失败 */
  agents: Pick<AgentsRepo, "get">;
  scheduler: RuleScheduler;
}

/** 行 → 协议对象。用 satisfies 而非 parse：类型对不上时编译就红，不必等运行时 */
function toRule(row: RuleRow): Rule {
  return {
    id: row.id,
    agentId: row.agentId,
    name: row.name,
    prompt: row.prompt,
    cron: row.cron,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt,
    lastStatus: row.lastStatus,
    lastSessionId: row.lastSessionId,
    failCount: row.failCount,
    pausedReason: row.pausedReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * 列表行：规则 + 下次运行时刻。
 *
 * 停用的规则没有"下次"（nextRunAt 为 null）：它不会自己跑，界面上写一个时间就是在骗人。
 * 算不出来（4 年内一次都不触发）时也是 null——界面据此说"这个时间永远不会到"。
 */
function toSummary(row: RuleRow, nextRunAt: number | null): RuleSummary {
  return {
    ...toRule(row),
    nextRunAt: row.enabled && nextRunAt !== null ? new Date(nextRunAt).toISOString() : null,
  };
}

/** zod 的第一条 issue 就是用户最先要改的那处；没有 issue 时给一句兜底 */
function firstIssue(issues: ReadonlyArray<{ message: string }>, fallback: string): string {
  return issues[0]?.message ?? fallback;
}

export function createRuleRoutes(deps: RuleRouteDeps): Hono {
  const routes = new Hono();

  /**
   * 规则列表。
   *
   * ?agentId= 可选：Bot 设置页只想知道"这个同事有几条定时任务"。
   * 传了但 Bot 不存在时返回空列表而不是 404——它问的是"这个 Bot 的规则"，
   * 而"没有规则"对这两种情况都是真话。
   */
  routes.get(`${API_PREFIX}/rules`, (c) => {
    const agentId = c.req.query("agentId")?.trim() ?? "";
    const rows = deps.rules.list(agentId === "" ? undefined : agentId);
    return c.json(
      RuleList.parse({
        rules: rows.map((row) => toSummary(row, deps.scheduler.nextRunAt(row))),
      }),
    );
  });

  routes.post(`${API_PREFIX}/rules`, async (c) => {
    const parsed = CreateRuleInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          // cron 的错误消息在协议层写好了人话（"要 5 段：分 时 日 月 周"），
          // 这里不覆盖它——"invalid input" 那种话只会让用户换一种写法再试一次
          detail: firstIssue(parsed.error.issues, "这条规则填得不对：检查名字、那句话和 cron。"),
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }
    if (deps.agents.get(parsed.data.agentId) === null) {
      return c.json(
        makeProblem("NOT_FOUND", { detail: "找不到这个 Bot，它可能已经被归档或删除了。" }),
        404,
      );
    }

    const row = deps.rules.create({
      agentId: parsed.data.agentId,
      name: parsed.data.name,
      prompt: parsed.data.prompt,
      cron: parsed.data.cron,
      ...(parsed.data.enabled === undefined ? {} : { enabled: parsed.data.enabled }),
    });
    // 新规则立刻参与排期：用户建完就是"从明天 9 点开始"，不该等下一次重启
    deps.scheduler.reschedule();
    return c.json(toRule(row), 201);
  });

  /**
   * 局部更新。
   *
   * 改了 cron 必须重排：定时器可能正定在旧时刻上，不重排的话新 cron 最快也要等
   * 老定时器醒来才生效（而老定时器可能是几小时后）。
   * 停用/启用同样要重排——停用的规则会从排期里消失，启用时要重新进来。
   */
  routes.patch(`${API_PREFIX}/rules/:id`, async (c) => {
    const id = c.req.param("id");
    if (deps.rules.get(id) === null) {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这条规则，它可能已经被删了。" }), 404);
    }

    const parsed = UpdateRuleInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: firstIssue(parsed.error.issues, "至少要改一项：名字、那句话、cron 或启用状态。"),
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    const updated = deps.rules.update(id, parsed.data);
    if (updated === null) {
      // 上面查过一次，中间被并发删掉了。如实说"没了"，别拿旧行拼一个"改好了"回去
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这条规则，它可能已经被删了。" }), 404);
    }
    deps.scheduler.reschedule();
    return c.json(toRule(updated));
  });

  routes.delete(`${API_PREFIX}/rules/:id`, (c) => {
    if (!deps.rules.remove(c.req.param("id"))) {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这条规则，它可能已经被删了。" }), 404);
    }
    deps.scheduler.reschedule();
    return c.body(null, 204);
  });

  /**
   * 立即跑一次。
   *
   * 202 而不是 200：这一轮可能跑几分钟，HTTP 不该挂着等它。返回的 sessionId 让界面
   * 立刻跳到那个会话去看进展——"已开始"如果没有任何地方能看到，就只是一句安慰。
   */
  routes.post(`${API_PREFIX}/rules/:id/run`, (c) => {
    const rule = deps.rules.get(c.req.param("id"));
    if (rule === null) {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这条规则，它可能已经被删了。" }), 404);
    }
    try {
      const { sessionId } = deps.scheduler.runNow(rule);
      return c.json(RuleRunResult.parse({ sessionId }), 202);
    } catch (error) {
      // 正在跑 / Bot 没了 / 模型没配：都是"现在跑不了"，409 + 一句人话。
      // 不分成几个错误码：用户要做的动作是同一个（等一会儿或去改规则）
      const detail = error instanceof Error ? error.message : "现在跑不了这条规则。";
      return c.json(makeProblem("CONFLICT", { detail }), 409);
    }
  });

  return routes;
}

export interface MountRulesDeps extends Omit<RuleRouteDeps, "rules" | "scheduler"> {
  /** 规则仓储。null = 这次构建没有库（一半的单测与 CLI 用不上定时任务），整块不挂载 */
  repo: RulesRepo | null;
  sessions: SessionsRepo;
  messages: MessagesRepo;
  bus: EventBus;
  logger: Pick<Logger, "info" | "warn" | "error">;
  running: Map<string, AbortController>;
  resolvePlans: ScheduledTurnDeps["resolvePlans"];
  runReplies: ScheduledTurnDeps["runReplies"];
}

/**
 * 把「定时规则」整块接上：造调度器、造跑一轮的函数、挂路由，返回调度器交给启动/关闭钩子。
 *
 * 为什么合并成一个函数给 app.ts：那个文件已经三千行，且别的支线也在这儿接线。
 * 接线只留一行，冲突面就最小——而调度器必须由 app.ts 内的闭包喂依赖，
 * 又不能反过来让 app.ts 持有它的生命周期，所以这里一次性把两件事都做完。
 */
export function mountRules(app: Hono, deps: MountRulesDeps): RuleScheduler | null {
  if (deps.repo === null) return null;

  const scheduler = new RuleScheduler({
    rules: deps.repo,
    logger: deps.logger,
    runRule: createScheduledTurn({
      agents: deps.agents,
      sessions: deps.sessions,
      messages: deps.messages,
      bus: deps.bus,
      resolvePlans: deps.resolvePlans,
      runReplies: deps.runReplies,
      running: deps.running,
      logger: deps.logger,
    }),
  });

  app.route("/", createRuleRoutes({ rules: deps.repo, agents: deps.agents, scheduler }));
  return scheduler;
}
