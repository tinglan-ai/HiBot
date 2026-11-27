import type { LlmProvider } from "@hibot/llm";
import { isMissedTooLong, nextRunAfter, parseCron } from "@hibot/protocol";
import type { AgentRow, RuleRow, RulesRepo } from "@hibot/store";
import type { EventBus } from "./events.js";
import type { Logger } from "./logger.js";
import type { AgentsRepo, MessagesRepo, SessionsRepo } from "./ports.js";
import { appendUserMessage } from "./turn.js";

/**
 * 定时规则的调度（PRD E7「到点自己干活」）。
 *
 * 这里只有两件事：**什么时候跑**（cron 解析 + 下次时刻，纯函数，能单测）和
 * **跑完怎么记账**（调度器）。真正"起一个会话跑一轮"由 app.ts 注入的
 * createScheduledTurn 做——它要复用发消息那条链路（网关选择、公司策略、群聊语义），
 * 在这里复制一套回合逻辑，第一次改协议就会漂开。
 *
 * cron 纯函数在 @hibot/protocol 里（`./cron-pure.ts`），设置面板也算同一份——
 * 界面预览的"下次运行：明天 09:00"与真正跑的时刻必须是同一个值。
 */
export {
  RULE_MISS_THRESHOLD_MS,
  describeCron,
  isMissedTooLong,
  nextRunAfter,
  parseCron,
  type CronSpec,
} from "@hibot/protocol";

/** 连续失败到这个次数就自动暂停：一个每次都挂的规则每小时烧一轮模型钱，没人想要 */
export const MAX_CONSECUTIVE_FAILURES = 3;

/** 自动暂停时写给用户看的原因（会直接显示在设置面板的红字里） */
export const AUTO_PAUSE_REASON = `连续 ${MAX_CONSECUTIVE_FAILURES} 次失败`;

/**
 * 单次定时器最多定这么远。
 *
 * setTimeout 的延时超过 2^31-1 毫秒会溢出成立即触发（规则就变成疯狂循环）；
 * 而规则可能设在几个月后。定到 1 小时后重算一次，既避开了溢出，
 * 也让"系统休眠了几小时"这种情况在醒来后能自己纠回来。
 */
const MAX_TIMER_MS = 60 * 60 * 1000;

/** 一轮回复的方案：谁回、走哪个网关、用哪个模型 */
export interface RuleReplyPlan {
  agent: AgentRow;
  provider: LlmProvider;
  model: string;
}

export interface ScheduledTurnDeps {
  agents: Pick<AgentsRepo, "get">;
  /** 落用户消息要完整的三件套（appendUserMessage 的签名要求，不是这里偷懒） */
  sessions: SessionsRepo;
  messages: MessagesRepo;
  bus: EventBus;
  /** 这一轮谁回、走哪个网关：由 app.ts 注入它自己的 resolveReplyPlans（含公司策略白名单） */
  resolvePlans: (
    responders: AgentRow[],
    totalResponders: number,
  ) => { plans: ReadonlyArray<RuleReplyPlan> } | { detail: string };
  /** 跑这一轮回复：app.ts 的 runReplies（发消息、重试、群聊补跑共用的那一份） */
  runReplies: (input: {
    sessionId: string;
    userText: string;
    responders: AgentRow[];
    plans: ReadonlyArray<RuleReplyPlan>;
    signal: AbortSignal;
    userMessageId?: string;
    /** 规则回合是后台回合：审批的等待上限按 12 小时算（计划 A4） */
    background?: boolean;
  }) => Promise<string[]>;
  /**
   * 会话 id → 取消器。与手动发消息共用同一个表：
   * 用户点「停止」时，定时跑起来的那一轮也得停得掉（否则界面上那个按钮是假的）。
   */
  running: Map<string, AbortController>;
  logger: Pick<Logger, "info" | "warn">;
  /** 测试注入假时钟；生产用 Date.now */
  now?: () => number;
}

/** 起一轮之后拿到的句柄：会话 id 立刻可用，跑完在 finished 上 */
export interface ScheduledTurnHandle {
  sessionId: string;
  /** resolve = 跑完了；reject = 这一轮失败（网关报错、模型没配…） */
  finished: Promise<void>;
}

/**
 * 造一个"按规则起一轮"的函数。
 *
 * 它做的事与用户手动发一条消息**一模一样**：建会话 → 落用户消息 → 跑回复。
 * 差别只有两个：会话标题用规则名（列表里一眼认出这是哪条规则跑出来的），
 * 以及 clientMessageId 由规则 id + 启动时刻拼成（同一个时刻重入不会落两条）。
 */
export function createScheduledTurn(deps: ScheduledTurnDeps) {
  return (rule: RuleRow): ScheduledTurnHandle => {
    const agent = deps.agents.get(rule.agentId);
    if (agent === null) {
      // Bot 被归档/删了。抛出去让调度器记一次失败：连续三次之后规则自己停下，
      // 而不是每次到点都在日志里刷一行没人看的 warn
      throw new Error("这条规则挂着的 Bot 已经不在了，给它换一个 Bot 再跑。");
    }

    // 标题用规则名：用户从规则列表点进会话时，标题栏写「早报」比写"新对话"有用得多
    const session = deps.sessions.create({ agentId: rule.agentId, title: rule.name });
    const responders = deps
      .sessions.participants(session.id)
      .map((id) => deps.agents.get(id))
      .filter((row): row is AgentRow => row !== null);
    if (responders.length === 0) {
      throw new Error("这个会话里的 Bot 都被归档了，定时任务没人能跑。");
    }

    const planned = deps.resolvePlans(responders, responders.length);
    // 没配模型 / 模型不在白名单：这就是"跑不起来"，不该假装跑过
    if ("detail" in planned) throw new Error(planned.detail);

    const controller = new AbortController();
    deps.running.set(session.id, controller);
    const startedAt = deps.now?.() ?? Date.now();

    const finished = (async (): Promise<void> => {
      try {
        // 用户消息先落库再跑：与手动发消息同一顺序，界面刷新后能看到"这句是规则发的"
        const userMessage = appendUserMessage(
          { sessions: deps.sessions, messages: deps.messages, bus: deps.bus },
          {
            sessionId: session.id,
            text: rule.prompt,
            clientMessageId: `rule:${rule.id}:${startedAt}`,
          },
        );
        await deps.runReplies({
          sessionId: session.id,
          userText: rule.prompt,
          responders,
          plans: planned.plans,
          signal: controller.signal,
          userMessageId: userMessage.id,
          // 到点跑的这一轮没人守在电脑前：它弹出来的审批要能等到第二天早上（A4）
          background: true,
        });
        deps.logger.info("定时规则跑完一轮", { ruleId: rule.id, sessionId: session.id });
      } finally {
        // 只删自己的控制器：与发消息那条 finally 同一条约定
        if (deps.running.get(session.id) === controller) deps.running.delete(session.id);
      }
    })();

    return { sessionId: session.id, finished };
  };
}

export interface RuleSchedulerDeps {
  rules: RulesRepo;
  /** 起一轮。由 app.ts 的 createScheduledTurn 提供 */
  runRule: (rule: RuleRow) => ScheduledTurnHandle;
  logger: Pick<Logger, "info" | "warn" | "error">;
  /** 测试注入假时钟，否则单测要等真实时间 */
  now?: () => number;
  /** 测试注入假定时器；返回的句柄原样交回 clearTimer */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * 规则的调度器。
 *
 * 只有一个定时器：每次重排都取"最近的一条"，到点再重排。每条规则一个 timer 看起来更直观，
 * 但改一条规则就要遍历全部句柄，而漏改一个句柄的表现是"这条规则按老 cron 一直在跑"——
 * 那种错没人查得出来。
 *
 * 不补跑历史积压：应用关了两天再打开，不会一口气建十几个会话。
 * 错过超过 2 小时的那一次只记"跳过"，这也是重启恢复时唯一正确的做法。
 */
export class RuleScheduler {
  readonly #deps: {
    rules: RulesRepo;
    runRule: (rule: RuleRow) => ScheduledTurnHandle;
    logger: Pick<Logger, "info" | "warn" | "error">;
  };
  readonly #now: () => number;
  readonly #setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;

  #timer: unknown = null;
  #stopped = true;
  /**
   * 排期代数。
   *
   * stop() 之后可能还有一个已经排进事件循环的回调（尤其是测试里的假定时器），
   * 靠这一代数字把它认出来并作废——比"假设 clearTimer 一定干净"可靠。
   */
  #generation = 0;
  /** 正在跑的规则。到点时若还在这里，本次跳过：一条规则的两轮不许重叠 */
  readonly #running = new Set<string>();
  /**
   * 已经排给每条规则的下次时刻。
   *
   * 到点时要靠它认账，而不是从库里重算：那一刻 last_run_at 还没写进去
   * （写入发生在 fire 里），重算会算出"下一次"，于是刚该跑的这一趟被自己跳过去了。
   * 第一次排期还是从库里算，所以重启后的行为不受影响。
   */
  readonly #planned = new Map<string, number>();

  constructor(deps: RuleSchedulerDeps) {
    this.#deps = { rules: deps.rules, runRule: deps.runRule, logger: deps.logger };
    this.#now = deps.now ?? Date.now;
    this.#setTimer = deps.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.#clearTimer =
      deps.clearTimer ??
      ((handle) => {
        // as: 这个句柄只可能是本模块自己 setTimeout 出来的
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
  }

  /** 是否已经启动。stop() 之后恒为 false，中间件/路由不必自己记 */
  get running(): boolean {
    return !this.#stopped;
  }

  /** 启动：读所有启用中的规则，把定时器定到最近的一条 */
  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#planned.clear();
    this.#schedule();
    this.#deps.logger.info("定时规则调度已启动", { rules: this.#deps.rules.listDue().length });
  }

  /** 停：清掉定时器。已经在跑的那一轮不中断（它属于用户的会话，不属于调度器） */
  stop(): void {
    this.#stopped = true;
    this.#generation += 1;
    this.#planned.clear();
    this.#clearTimer(this.#timer);
    this.#timer = null;
  }

  /**
   * 规则被增删改之后重排。
   *
   * 必须显式调用：定时器已经定在上一条规则的时刻上，改了 cron 不重排，
   * 新时间最快也要等到老定时器醒来才生效（可能是一小时后）。
   */
  reschedule(): void {
    if (this.#stopped) return;
    // 清缓存再排：cron/启用状态可能刚被改过，旧的下次时刻已经不作数了
    this.#planned.clear();
    this.#schedule();
  }

  /**
   * 立即跑一次（路由的「立即运行」）。
   *
   * 返回的会话 id 是同步拿到的（建会话是同步动作），所以 HTTP 可以立刻回 202；
   * 结果在后台落账，界面过一会儿刷新列表就能看到 ok/failed。
   */
  runNow(rule: RuleRow): { sessionId: string } {
    if (this.#running.has(rule.id)) {
      throw new Error("这条规则正在跑，等它结束再点。");
    }
    const at = new Date(this.#now()).toISOString();
    this.#running.add(rule.id);
    // 手动跑过之后，原来排好的那一刻依据（last_run_at）变了，排期缓存必须作废
    this.#planned.delete(rule.id);
    this.#touch(rule.id, at);
    try {
      return { sessionId: this.#launch(rule, at).sessionId };
    } catch (error) {
      // 建会话就失败了（Bot 没了 / 模型没配）：这里必须把 running 放掉，
      // 否则这条规则从此永远显示"正在跑"，连手动再点都点不了
      this.#running.delete(rule.id);
      this.#recordFailed(rule.id, at, error);
      throw error;
    }
  }

  /**
   * 这条规则下一次正常触发的时刻（毫秒）；算不出来是 null。
   *
   * 纯算：不写库、不排期。路由与设置列表读它——读一次列表顺手改一次
   * "最近一次结果"是不能接受的副作用。
   */
  nextRunAt(rule: RuleRow): number | null {
    // 优先用调度器手里那一份：界面显示的时刻与真正要触发的时刻必须是同一个，
    // 从库里重算会在边界上差一次（比如正好卡在触发点的那一毫秒）
    return this.#planned.get(rule.id) ?? this.#peek(rule, this.#now());
  }

  /** 排期：算出每条规则的到点时刻，到点的立刻跑，其余的定到最近的那一条 */
  #schedule(): void {
    this.#clearTimer(this.#timer);
    this.#timer = null;
    if (this.#stopped) return;

    const now = this.#now();
    const generation = this.#generation;
    const due: RuleRow[] = [];
    let earliest: number | null = null;
    const live = new Set<string>();

    /** 记下最近的那一条。传 undefined 表示这条规则这次没有未来时刻（cron 坏了） */
    const track = (at: number | undefined): void => {
      if (at === undefined) return;
      if (earliest === null || at < earliest) earliest = at;
    };

    for (const rule of this.#deps.rules.listDue()) {
      live.add(rule.id);

      const planned = this.#planned.get(rule.id);
      if (planned === undefined) {
        const at = this.#nextAt(rule, now);
        if (at === null) continue;
        if (at > now) {
          this.#planned.set(rule.id, at);
          track(at);
          continue;
        }
        // 算出来那一刻已经过去（错过不到阈值）：该立刻补跑。
        // 但上一轮还没跑完就跳过——这条规则的两轮不许重叠
        if (this.#skipIfRunning(rule, now)) {
          track(this.#planned.get(rule.id));
          continue;
        }
        due.push(rule);
        continue;
      }

      if (planned > now) {
        track(planned);
        continue;
      }

      // 排好的那一刻到了
      this.#planned.delete(rule.id);
      if (this.#skipIfRunning(rule, now)) {
        track(this.#planned.get(rule.id));
        continue;
      }
      due.push(rule);
    }

    // 被删/停用的规则把缓存一起清掉：否则重新启用时会拿着一个早就过期的时刻直接开跑
    // 遍历中删掉当前键是 Map 规范明确允许的（迭代器会跳到下一个），不必先拷一份
    for (const id of this.#planned.keys()) {
      if (!live.has(id)) this.#planned.delete(id);
    }

    for (const rule of due) {
      this.#planned.delete(rule.id);
      void this.#fire(rule);
      // 起跑之后立刻把下一次排上：这一轮可能跑好几分钟，而"跑不完就该跳过下一次"
      // 只有真有定时器到点才会被发现。排期缓存里放的是下一次，不是刚消费掉的这一刻。
      const after = this.#after(rule, now);
      if (after === null) continue;
      this.#planned.set(rule.id, after);
      track(after);
    }

    if (earliest === null) return;
    const delay = Math.min(Math.max(earliest - now, 0), MAX_TIMER_MS);
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      // stop() 之后残留的回调，或者已经被新排期取代的那一次：直接作废
      if (this.#stopped || generation !== this.#generation) return;
      this.#schedule();
    }, delay);
  }

  /**
   * 这条规则的下次触发时刻。
   *
   * 从"上一次开始运行"往后算，而不是永远从 now 算：9:00 跑过、9:40 重启，
   * 该期待的是 10:00，不是 9:40 之后的第一分钟。
   *
   * 顺手把两件事做掉：
   *   · 算出来的那一次已经过去且超过阈值 → 记一笔"跳过"，下次从 now 往后算；
   *   · 已经过去但没超阈值（应用刚重启）→ 返回 now，让调用方当成"到点"立刻补跑。
   */
  #nextAt(rule: RuleRow, now: number): number | null {
    const spec = parseCron(rule.cron);
    // 库里的 cron 本该被协议校验过，但库可以被手改：算不出来就不排期，
    // 但并不删规则——用户能在列表里看到它、能改好它（nextRunAt 显示为空）
    if (spec === null) return null;

    const next = nextRunAfter(spec, this.#base(rule, now));
    if (next === null) return null;
    if (next.getTime() > now) return next.getTime();

    if (rule.lastRunAt !== null && isMissedTooLong(next, new Date(now))) {
      this.#recordSkipped(rule.id, new Date(now).toISOString());
      return this.#peek(rule, now);
    }
    return now;
  }

  /**
   * 这一刻到了，但上一轮还没跑完：跳过本次并留痕。
   *
   * 返回 true = 已被跳过（调用方不要再把它放进 due）。跳过之后也要把下一次排上，
   * 否则这条规则从此没有定时器，等于被自己的"正在跑"永久卡死。
   */
  #skipIfRunning(rule: RuleRow, now: number): boolean {
    if (!this.#running.has(rule.id)) return false;
    this.#recordSkipped(rule.id, new Date(now).toISOString());
    const after = this.#after(rule, now);
    if (after !== null) this.#planned.set(rule.id, after);
    return true;
  }

  /** 严格晚于 now 的下一次（不受 lastRunAt 影响）：给"跑完/跳过之后接着排"用 */
  #after(rule: RuleRow, now: number): number | null {
    const spec = parseCron(rule.cron);
    if (spec === null) return null;
    return nextRunAfter(spec, new Date(now))?.getTime() ?? null;
  }

  /** 从哪一刻往后算："上一次开始运行"，没有就此刻 */
  #base(rule: RuleRow, now: number): Date {
    const parsedLast = rule.lastRunAt === null ? Number.NaN : Date.parse(rule.lastRunAt);
    return Number.isFinite(parsedLast) ? new Date(parsedLast) : new Date(now);
  }

  /**
   * 只算下一次，不记账。
   *
   * 算出来的时刻已经过去时（应用关过、或者调度器马上要补跑那一次），
   * 展示的是"从此刻起的下一次"——界面上给出一个过去的时间会让用户以为规则卡住了。
   */
  #peek(rule: RuleRow, now: number): number | null {
    const spec = parseCron(rule.cron);
    if (spec === null) return null;
    const next = nextRunAfter(spec, this.#base(rule, now));
    if (next === null) return null;
    if (next.getTime() > now) return next.getTime();
    const after = nextRunAfter(spec, new Date(now));
    return after?.getTime() ?? null;
  }

  /** 到点：不许重叠，跑完落账并重排 */
  async #fire(rule: RuleRow): Promise<void> {
    const at = new Date(this.#now()).toISOString();
    if (this.#running.has(rule.id)) {
      // 上一轮还没跑完。跳过本次并留痕：不记的话，用户看到的是
      // "9:00 和 10:00 都该跑，但只有 9:00 那次有结果"，而没有任何解释
      this.#recordSkipped(rule.id, at);
      return;
    }

    this.#running.add(rule.id);
    try {
      this.#touch(rule.id, at);
      await this.#launch(rule, at).finished;
    } catch (error) {
      // 连会话都没建起来（Bot 被归档、模型没配）：落一次失败，连续三次会自动暂停
      this.#running.delete(rule.id);
      this.#recordFailed(rule.id, at, error);
      this.#schedule();
    }
  }

  /**
   * 起一轮并挂上落账。
   *
   * 返回的 finished 永远不会 reject：成功/失败都在这里记账，调用方只看日志与库。
   * 这样两种调用方（定时到点、手动立即运行）都不必各自写一遍 try/catch。
   */
  #launch(rule: RuleRow, at: string): ScheduledTurnHandle {
    const handle = this.#deps.runRule(rule);
    const finished = handle.finished
      .then(
        () => {
          this.#deps.rules.markRun(rule.id, { at, status: "ok", sessionId: handle.sessionId });
        },
        (error: unknown) => {
          this.#recordFailed(rule.id, at, error);
        },
      )
      .finally(() => {
        this.#running.delete(rule.id);
        // 跑完必须重排：跑的过程中时间往前走了，原来定下的时刻可能已经过去
        this.#schedule();
      });
    return { sessionId: handle.sessionId, finished };
  }

  /** 记一次失败；连续到上限就自动暂停。所有异常都在这里吞掉——记账失败不该反过来炸掉调度 */
  #recordFailed(ruleId: string, at: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    try {
      const updated = this.#deps.rules.markRun(ruleId, { at, status: "failed", sessionId: null });
      if (updated === null) return;
      if (updated.failCount >= MAX_CONSECUTIVE_FAILURES) {
        this.#deps.rules.pause(updated.id, AUTO_PAUSE_REASON);
        this.#deps.logger.warn("定时规则连续失败，已自动暂停", {
          ruleId,
          name: updated.name,
          failCount: updated.failCount,
          detail,
        });
        return;
      }
      this.#deps.logger.warn("定时规则这一轮失败", { ruleId, failCount: updated.failCount, detail });
    } catch (markError) {
      // 宿主正在关闭时库可能已经关了。进程都要退了，日志里留一句就够
      this.#deps.logger.warn("定时规则失败未能写入库", {
        ruleId,
        detail: markError instanceof Error ? markError.message : String(markError),
      });
    }
  }

  /** 只更新时间戳：跑的过程中"最近一次运行"就该是这次，而不是上一次 */
  #touch(ruleId: string, at: string): void {
    try {
      this.#deps.rules.touchRun(ruleId, at);
    } catch (error) {
      this.#deps.logger.warn("定时规则开始时间未能写入库", {
        ruleId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #recordSkipped(ruleId: string, at: string): void {
    try {
      this.#deps.rules.markRun(ruleId, { at, status: "skipped", sessionId: null });
    } catch (error) {
      this.#deps.logger.warn("定时规则的跳过未能写入库", {
        ruleId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
