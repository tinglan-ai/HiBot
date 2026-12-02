import type { LlmProvider } from "@hibot/llm";
import type { AgentRow, JournalRow, SessionRow, TurnPlanRow } from "@hibot/store";
import type { PermissionTier } from "@hibot/tools";
import type { EventBus } from "./events.js";
import type { Logger } from "./logger.js";
import type {
  AgentsRepo,
  ApprovalsRepo,
  JournalRepo,
  MessagesRepo,
  SessionsRepo,
  TurnPlansRepo,
} from "./ports.js";
import { DELEGATION_HINT } from "./mentions.js";
import { readDecision } from "./turn.js";
import type { ApprovalDecision, resumeTurn, runAssistantTurn, RunTurnDeps } from "./turn.js";

/**
 * 恢复：进程重启（或中途被杀）之后把没跑完的活接着跑完。
 *
 * 这里有两条路，顺序是有讲究的：
 * 1. 断点续跑（recoverApprovedCheckpoints）：审批已经批准、工具还没执行；
 * 2. 回合计划补跑（recoverTurnPlans）：群聊里还没开口的参与者。
 *
 * 启动时先跑 1 再跑 2；同会话内必须串行（sessionRecoveryChains），否则第二条
 * 断点会撞上第一条占住的会话，只落下一句「重启应用会自动重试」。
 *
 * 单独成模块的原因：这块逻辑改过六次、修过六处缺陷。但搬出来必须**行为零变化**，
 * 所以下面每个函数都是原样搬过来的，连分支顺序和 await 顺序都没动。
 *
 * 依赖一律走 RecoveryDeps，不从闭包里抓：
 * - 仓储 / bus / logger 是纯依赖；
 * - turnDeps、runAssistantTurn、resumeTurn、pickModel、findLiveSession、tierFor、
 *   systemPromptFor 是宿主那边的策略（tierFor 读的是宿主那个可变全局档位，
 *   设置里改完当场生效），注入进来才能单测：假 resumeTurn 一句断言就能覆盖
 *   「续跑失败要落库、要发事件」这条；
 * - running / resuming / sessionRecoveryChains / planPumps 这几个**可变的运行时 Map
 *   仍由宿主创建并持有**，这里只操作它们：生命周期归宿主，串行与去重的语义归这里。
 */

/**
 * 群聊并行上限。
 *
 * 3 只同时开口是"用户读得过来"与"网关撑得住"的交点：再多会像几台电视一起响，
 * 再少一只，N 个同事的等待时间又回到 N 倍。
 */
export const GROUP_REPLY_CONCURRENCY = 3;

/**
 * 并发池：最多 limit 个任务同时跑。
 *
 * start 在任务真正跑之前同步调用（发 agent.typing true），finish 在任务结束后
 * 无论成败都调（灭灯）。启动阶段先把前 limit 个任务的 start 全部发完再开跑：
 * "几只 Bot 都在输入"必须先于任何一条回复出现，而不是第一个字都出来了第二只才亮灯。
 *
 * abort 后不再领取新任务；已经在跑的任务靠自己的 signal 收尾。
 * 单个任务失败不打断其他参与者，失败原因按发生顺序收集给调用方记账。
 */
export async function runInPool<T>(
  tasks: readonly T[],
  limit: number,
  signal: AbortSignal,
  start: (task: T) => void,
  run: (task: T) => Promise<void>,
  finish: (task: T) => void,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  if (signal.aborted || tasks.length === 0) return failures;
  const width = Math.max(1, Math.min(limit, tasks.length));
  const initial = tasks.slice(0, width);
  // 先全部亮灯，再跑：两者之间有 await 的话，先跑的那只可能已经把回复写出来了
  for (const task of initial) start(task);

  let cursor = initial.length;
  const workers = initial.map(async (first) => {
    let task: T | undefined = first;
    while (task !== undefined) {
      try {
        await run(task);
      } catch (error) {
        failures.push(error);
      } finally {
        finish(task);
      }
      if (signal.aborted) return;
      task = tasks[cursor];
      cursor += 1;
      if (task !== undefined) start(task);
    }
  });
  await Promise.all(workers);
  return failures;
}

/** 断点续不上的两种原因（调用方按它决定提示与状态码）。 */
export type ResumeBlocker = "busy" | "not_resumable";

/** resumeApproval 的结果：ok:false 表示这趟没跑，调用方必须如实告诉用户。 */
export type ResumeResult = { ok: true; done: Promise<void> } | { ok: false; code: ResumeBlocker; message: string };

/**
 * 恢复逻辑要的全部依赖。
 *
 * 仓储与事件总线是数据面；带函数的那几项是宿主那边的策略（模型选择、档位取严、
 * 系统提示拼装、回合依赖装配），注入进来是为了让这块逻辑能被单测覆盖。
 */
export interface RecoveryDeps {
  journal: JournalRepo;
  approvals: ApprovalsRepo;
  turnPlans: TurnPlansRepo;
  messages: MessagesRepo;
  sessions: SessionsRepo;
  agents: AgentsRepo;
  bus: EventBus;
  logger: Logger;
  /** 一个回合要用的依赖。tier 是「这一次实际生效的档位」，已经算好再传进来 */
  turnDeps: (tier: PermissionTier) => RunTurnDeps;
  runAssistantTurn: typeof runAssistantTurn;
  resumeTurn: typeof resumeTurn;
  /** 这个 Bot 该用哪个网关与模型；null = 没配模型 */
  pickModel: (agent?: {
    providerId?: string | null;
    model?: string | null;
  }) => { provider: LlmProvider; model: string } | null;
  /** 会话存在且没被归档 */
  findLiveSession: (id: string) => SessionRow | null;
  /** 实际生效的档位：Bot 只能更严；没有 Bot 的旧断点按全局档位跑 */
  tierFor: (agent: AgentRow | null) => PermissionTier;
  /** 系统提示（人格 + 全局规则） */
  systemPromptFor: (agent: AgentRow) => string;
  /**
   * 可变的运行时状态，由宿主创建并持有。
   * 这里只读只写，不负责创建：生命周期归宿主，恢复模块换一份 Map 不该影响宿主。
   */
  running: Map<string, AbortController>;
  resuming: Map<string, Promise<void>>;
  sessionRecoveryChains: Map<string, Promise<void>>;
  planPumps: Map<string, Promise<void>>;
}

/**
 * 一次启动扫描的结果。
 *
 * 只统计**扫描这一刻**能确定的事，不假装知道异步续跑的成败——那是每条会话链自己
 * 记日志、approvals.resume_error 自己告诉用户的事。给调用方这个结构，是因为
 * "启动恢复排了几趟 / 扫描压根就失败了"以前只藏在 logger 深处：启动流程拿不到结果，
 * 就只能回一句"已经恢复过了"。现在调用方能把这段事实写进一行启动日志。
 */
export interface RecoveryScan {
  /** 排进恢复链的会话数（每会话一条串行链，里面的断点 / 计划在链里跑完） */
  resumed: number;
  /** 扫描本身失败的次数：1 = 连库都读不出来，0 = 扫描正常走完 */
  failed: number;
}

/** 宿主拿到手的东西：路由与启动钩子调的就是这几个。 */
export interface Recovery {
  /** 把「审批已批准、但断点还在」的回合接着跑完；不传 sessionId = 扫全部 */
  recoverApprovedCheckpoints(sessionId?: string): RecoveryScan;
  /** 启动时扫一遍没跑完的群聊回合计划 */
  recoverTurnPlans(): RecoveryScan;
  /** 这个断点现在能不能续（busy / not_resumable / null 表示能续） */
  resumeBlocker(row: JournalRow): ResumeBlocker | null;
  /** 从断点续跑一条已决定的审批 */
  resumeApproval(row: JournalRow, decision: ApprovalDecision): ResumeResult;
}

export function createRecovery(deps: RecoveryDeps): Recovery {
  const { journal, approvals, turnPlans, messages, sessions, agents, bus, logger } = deps;
  const { running, resuming, sessionRecoveryChains, planPumps } = deps;

  /**
   * 启动时恢复不了的"已批准但未执行"断点，原因写在 approvals.resume_error 里。
   *
   * 以前只放内存 Map，重启一次就丢；而这类审批最常见的成因恰恰是"重启后网关没了"。
   * 现在由仓储持久化，GET /v1/approvals 从库里捞出来，跨重启还在。
   */
  function rememberResumeError(approvalId: string, reason: string | null): void {
    try {
      approvals.setResumeError(approvalId, reason);
    } catch (error) {
      // 宿主正在关停/测试已关库时写失败不该把续跑的收尾也砸掉；日志留证据
      logger.error("记录续跑失败原因失败", {
        approvalId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 断点续跑要的模型与档位。返回 null 表示这个断点已经跑不起来了
   * （会话被删、Bot 被归档、或网关没配），调用方必须明确告诉用户，而不是假装成功。
   */
  function planResume(row: JournalRow): { provider: LlmProvider; model: string; tier: PermissionTier } | null {
    // 会话删了就不再续跑：断点里的工具调用属于一场用户已经放弃的对话
    if (deps.findLiveSession(row.sessionId) === null) return null;
    const agent = row.agentId === null ? null : agents.get(row.agentId);
    if (row.agentId !== null && agent === null) return null;
    const resolved = deps.pickModel(agent ?? undefined);
    if (resolved === null) return null;
    // 档位取严的判定只有一份（宿主传进来的 tierFor），这里不再抄一遍
    const tier = deps.tierFor(agent);
    return { provider: resolved.provider, model: resolved.model, tier };
  }

  /** 这个断点现在能不能续：忙和跑不起来要分开回答，前端提示完全不同。 */
  function resumeBlocker(row: JournalRow): ResumeBlocker | null {
    // 已有回合在跑：绝不能覆盖 running 里的控制器，否则"停止"会停错回合，
    // 原来那一轮结束后还会把自己的控制器从 map 里删掉（比较身份后不会，但 map 已被覆盖）
    if (running.has(row.sessionId)) return "busy";
    return planResume(row) === null ? "not_resumable" : null;
  }

  /**
   * 断点续跑成功后，把这只 Bot 记进同一会话里还没跑完的回合计划的完成名单。
   *
   * 两条恢复路径是有先后顺序的：启动时 recoverApprovedCheckpoints 先占住会话续跑挂起的那只，
   * recoverTurnPlans 发现会话忙就把计划留到下次启动。等到"下次启动"，断点早就跑完删掉了，
   * 计划却还记着那只 Bot 没回——于是它被重新跑一遍。这里补上这笔账，顺序问题才真正收口。
   *
   * 只认"最近一条还没结束的计划"，且只在这只 Bot 确实在名单里时才记：
   * 同一个会话里可能有多个历史计划，按会话捞全部再逐个标会让旧计划也被误改。
   * 记账失败不能把已经跑完的续跑报成失败——那趟是真的跑完了，日志留证据即可。
   */
  function markResumedInTurnPlan(row: JournalRow): void {
    if (row.agentId === null) return;
    try {
      /**
       * 续跑路上又撞上一条新审批时，这一趟只是"又挂起了"，回合并没有跑完。
       * 判断依据只能是"这个 Bot 还有没有断点"：有就说明它仍在等用户，
       * 记进完成名单会让计划误以为它答完了，真正的续跑再也轮不到它。
       */
      if (journal.listBySession(row.sessionId).some((pending) => pending.agentId === row.agentId)) return;
      // 计划按 created_at 升序，最后一条就是这一轮最新建的那份
      const plan = turnPlans.listRunningBySession(row.sessionId).at(-1);
      if (plan === undefined) return;
      if (!plan.responderIds.includes(row.agentId)) return;
      turnPlans.markCompleted(plan.id, row.agentId);
      logger.info("断点续跑完成，已记入回合计划", {
        planId: plan.id,
        sessionId: row.sessionId,
        agentId: row.agentId,
      });
    } catch (error) {
      logger.error("断点续跑完成但记账失败", {
        approvalId: row.approvalId,
        sessionId: row.sessionId,
        agentId: row.agentId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 从断点续跑一条已决定的审批（HIB-064）。
   *
   * 返回 ok:false 表示这趟没跑：会话还在回复另一条消息（busy），或者断点已经
   * 跑不起来了（Bot 被归档、会话被删、网关没了）。调用方必须把后者如实告诉用户——
   * 最坏的一种谎是回 200 然后什么都不做。
   *
   * 同一个审批只允许一趟在跑：resuming 里存着那一趟的 Promise，后来的调用直接复用它。
   * 断点在工具执行完之后才删，所以"删与执行之间"不再有第二个请求能钻的窗口。
   */
  function resumeApproval(row: JournalRow, decision: ApprovalDecision): ResumeResult {
    const existing = resuming.get(row.approvalId);
    if (existing !== undefined) return { ok: true, done: existing };

    const blocker = resumeBlocker(row);
    if (blocker === "busy") {
      return { ok: false, code: "busy", message: "这个会话还在回复另一条消息" };
    }
    const plan = planResume(row);
    if (plan === null) {
      return { ok: false, code: "not_resumable", message: "这个断点已经接不上了（会话被删、Bot 被归档或网关没了）。" };
    }

    // 续跑也是一次回合：用户点「停止」必须能停掉它，否则一个跑歪的续跑只能等它自己结束。
    // 上面已经确认没有别的回合并发在跑，这里 set 不会覆盖任何人的控制器。
    const controller = new AbortController();
    running.set(row.sessionId, controller);

    const run = (async () => {
      // 续跑也是"这只 Bot 正在回复"：没有名字的旧断点不发，避免界面上凭空冒出一个无名指示
      const typingAgentId = row.agentId;
      if (typingAgentId !== null) {
        bus.emit({ type: "agent.typing", sessionId: row.sessionId, agentId: typingAgentId, active: true });
      }
      try {
        const resumed = await deps.resumeTurn(deps.turnDeps(plan.tier), row, decision, {
          provider: plan.provider,
          model: plan.model,
          signal: controller.signal,
        });
        // 这一趟跑通了：清掉上一次失败留下的红字。不清的话用户会一直以为还没执行。
        rememberResumeError(row.approvalId, null);
        /**
         * 断点续跑把这只 Bot 的回合跑完了，回合计划必须认这笔账：
         * 启动时断点恢复先跑、计划恢复后跑，计划若仍记着它"没回"，
         * 下一次启动会把同一只 Bot 在同一轮里再答一遍（重复发言 + 重复烧模型）。
         *
         * 只有真的跑完才记：resumeTurn 返回 null 表示这一趟没跑（审批还没决定、
         * 或断点已经作废），那时记账会让计划以为它答完了，真正该续跑的时候反而轮不到它。
         */
        if (resumed !== null) markResumedInTurnPlan(row);
      } catch (error) {
        // 续跑失败不能静默：断点可能已经消费，用户必须知道它没跑完。
        // 原因落库，历史与待办都能如实显示，而不是只闪一下 console。
        const message = error instanceof Error ? error.message : String(error);
        rememberResumeError(row.approvalId, message);
        logger.error("回合续跑失败", {
          approvalId: row.approvalId,
          sessionId: row.sessionId,
          detail: message,
        });
        bus.emit({
          type: "error",
          code: "RESUME_FAILED",
          message: `接上那段对话时出错了：${message}`,
          retryable: false,
        });
      } finally {
        if (typingAgentId !== null) {
          bus.emit({ type: "agent.typing", sessionId: row.sessionId, agentId: typingAgentId, active: false });
        }
        resuming.delete(row.approvalId);
        // 只删自己那个：期间用户可能已经开始了一个新回合
        if (running.get(row.sessionId) === controller) running.delete(row.sessionId);
        /**
         * 会话空出来了：启动时因为"还在续跑"被跳过的群聊计划现在能补了。
         *
         * 不在这里补的话，那一轮要等用户下次重启才接着跑——而界面上的"正在输入"
         * 早已灭掉，用户看到的是半场回复加一句解释都没有。pumpTurnPlans 自带并发闸，
         * 恢复链尾部也会调它，两边不会打架。
         *
         * 必须挂 .catch：这一趟没人 await（恢复链要么已经跑完、要么走的是另一条路径）。
         * 而 pumpTurnPlans 会 reject——resumeTurnPlan 在它自己的 try 之外还要读会话、
         * 读原始用户消息、拼参与者名单、写完成名单，任何一步抛出来都在那里。丢掉这个
         * Promise 就等于把"哪一趟补跑炸了"变成一条 unhandled rejection：进程不崩
         * （没开 --unhandled-rejections=strict），但日志里只剩噪音、失败被吞干净。
         */
        void pumpTurnPlans(row.sessionId).catch((error: unknown) => {
          logger.warn("恢复收尾补跑群聊计划失败", {
            sessionId: row.sessionId,
            detail: error instanceof Error ? error.message : String(error),
          });
        });
      }
    })();
    resuming.set(row.approvalId, run);
    return { ok: true, done: run };
  }

  /**
   * 启动恢复：把"审批已批准、但断点还在"的回合接着跑完。
   *
   * 这是进程在"用户点完批准"和"工具真正执行"之间被杀留下的现场。不处理的话，
   * 审批是终态（点不了第二次），断点永远躺着，操作永远不执行。
   *
   * 跑不起来的（Bot 被归档、网关没了）不删断点，把原因写进 approvals.resume_error，
   * 由 GET /v1/approvals 带 resumeError 如实告诉用户。
   */
  function recoverApprovedCheckpoints(sessionId?: string): RecoveryScan {
    let rows: JournalRow[];
    try {
      rows = sessionId === undefined ? journal.listAll() : journal.listBySession(sessionId);
    } catch (error) {
      // 一条坏断点不该让宿主起不来；续跑要完整现场，但启动扫描可以跳过并留日志。
      // 但"跳过"必须让调用方知道：failed:1 才会出现在启动日志里，否则只剩库深处那行 error
      logger.error("启动恢复扫描断点失败", {
        sessionId: sessionId ?? null,
        detail: error instanceof Error ? error.message : String(error),
      });
      return { resumed: 0, failed: 1 };
    }
    /**
     * 按会话排队，而不是边扫边起。
     *
     * 以前是同步 for 循环：第一条 resumeApproval 立刻 running.set 占住会话，
     * 同会话的第二条断点随即撞上 busy 分支，只写一句"重启应用会自动重试"——
     * 用户已经按这句话重启过一次了。群聊里两只 Bot 同时等审批、都点了允许、
     * 进程被杀，就是这个现场。现在同一会话的续跑串成一条链，前一条跑完再起下一条。
     */
    const touched = new Set<string>();
    for (const row of rows) {
      if (journalKeep(row)) touched.add(row.sessionId);
    }
    // 扫描只管排队、不等恢复跑完：recoverSession 返回的 Promise 不会 reject（见它的定义）
    for (const sid of touched) void recoverSession(sid);
    return { resumed: touched.size, failed: 0 };
  }

  /** 启动扫描的清理与筛选：只有"决定已落定、断点还在、会话还活着"的才值得续跑 */
  function journalKeep(row: JournalRow): boolean {
    // 会话删了就不再有"待执行"：断点是上一场对话的现场
    if (deps.findLiveSession(row.sessionId) === null) {
      journal.delete(row.id);
      return false;
    }
    const approval = approvals.get(row.approvalId);
    if (!approval) {
      // 审批被删意味着会话被清理过：断点没有可执行的东西
      journal.delete(row.id);
      return false;
    }
    // pending/suspended 等用户决定；denied/expired 确定不执行，断点作废
    if (approval.status !== "approved_once" && approval.status !== "approved_task" && approval.status !== "approved_always") {
      if (approval.status !== "pending" && approval.status !== "suspended") journal.delete(row.id);
      return false;
    }
    return readDecision(approval.status) !== null;
  }

  /**
   * 补跑本会话里还没跑完的群聊计划。
   *
   * 启动时若断点续跑先占住了会话，计划恢复会把它留到"下次启动"——
   * 而那时界面上的"正在输入"早已灭掉，用户看到的是半场回复、一句解释都没有。
   * 断点续跑一结束就回到这里补跑，用户不需要重启第二次。
   *
   * planPumps 是并发闸：两只 Bot 同时往一条消息流里写是最坏的结果，
   * 而这个函数有两个入口（恢复链尾、断点续跑的 finally）。
   */
  function pumpTurnPlans(sessionId: string): Promise<void> {
    const inflight = planPumps.get(sessionId);
    // 已经在补了：返回同一趟，调用方可以 await 到它真跑完
    if (inflight !== undefined) return inflight;
    /** 这一趟真正补完的计划数：>0 才说明会话确实被它占过（见 finally 里的交接） */
    let ranPlans = 0;
    /** 补跑自己炸了（异常没落到计划的终态上） */
    let broke = false;
    const body = (async () => {
      let rows: TurnPlanRow[];
      try {
        rows = turnPlans.listRunningBySession(sessionId);
      } catch (error) {
        logger.error("补跑群聊计划：读取计划失败", {
          sessionId,
          detail: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      for (const plan of rows) {
        // 又忙了（用户抢先发了一条消息）：留给那一轮的收尾再触发，别抢同一条消息流
        if (running.has(sessionId)) return;
        await resumeTurnPlan(plan);
        ranPlans += 1;
      }
    })().catch((error: unknown) => {
      // 补跑还没把这份计划落到终态就抛出来了：那不是"跑完释放会话"，
      // 交接过去只会把同一处异常再走一遍，排几次炸几次
      broke = true;
      throw error;
    });
    const run = body.finally(() => {
      if (planPumps.get(sessionId) === run) planPumps.delete(sessionId);
      if (broke || ranPlans === 0) return;
      /**
       * 这一趟占过会话 → 期间被"会话忙"挡回来的断点现在能续了，把恢复链再排一次。
       *
       * 不排的话，那些断点只落下一句"等它结束后会自动重试"，而"自动重试"的触发方
       * 只写在发消息 / 重新生成路由的 finally 里（app.ts 那两处 recoverApprovedCheckpoints）：
       * 补跑不是回合，它没有那个 finally，于是被挡住的审批要等用户下一条消息或者下次重启。
       *
       * 不会叠出第二条链：recoverSession 本来就按会话排队，链在排/在跑时只是续在它后面，
       * 同一会话永远只有一条链。也排不成死循环：只有"这一趟真的补完过一份计划"才排，
       * 而 resumeTurnPlan 无论成功、失败还是跳过，都会把那份计划从 running 里拿走
       * （markCompleted 齐了即 done，否则 markFailed），能触发交接的计划数是有限的；
       * 交接出来的那一趟若又被忙挡住，它自己那次补跑没跑过计划，就到此为止。
       */
      void recoverSession(sessionId);
    });
    planPumps.set(sessionId, run);
    return run;
  }

  /**
   * 把一个会话的断点续跑排成一条串行链。
   *
   * 启动扫描与回合收尾都会调它。同会话两次调用必须排队：并发起来就又是"第二条撞 busy"。
   *
   * 返回的 Promise **不会 reject**：链体（resumeSessionCheckpoints）里每一步失败都在
   * run() 的 .catch 里记过了。所以所有调用点都可以「void recoverSession(...)」——
   * 这是"扫描只管排队、不等恢复跑完"的代价，也是它不需要调用方兜底的原因。
   */
  function recoverSession(sessionId: string): Promise<void> {
    const run = (): Promise<void> =>
      resumeSessionCheckpoints(sessionId).catch((error: unknown) => {
        logger.error("会话恢复链失败", {
          sessionId,
          detail: error instanceof Error ? error.message : String(error),
        });
      });
    const prev = sessionRecoveryChains.get(sessionId);
    /**
     * 没有排队时**同步开始**：启动扫描里的清理与"跑不起来"的记账必须赶在
     * 界面第一次拉 /v1/approvals 之前落库，否则用户打开应用时那张卡不见了。
     * 排队时才真的延后到上一条结束。
     */
    const next = prev === undefined ? run() : prev.then(run);
    sessionRecoveryChains.set(sessionId, next);
    /**
     * 收尾用 then 双侧而不是 finally：finally 会**造一个新 Promise**，丢掉它以后一旦
     * reject 就没人接——这里正好是本次要修的那类隐患。next 目前不会 reject（run() 挂了
     * .catch，prev 又只是更早的 next），但这层保证靠推理，不该靠一个悬空 Promise 去赌。
     */
    const settle = (): void => {
      if (sessionRecoveryChains.get(sessionId) === next) sessionRecoveryChains.delete(sessionId);
    };
    void next.then(settle, settle);
    return next;
  }

  /** 一个会话里所有已批准断点：一条跑完再跑下一条 */
  async function resumeSessionCheckpoints(sessionId: string): Promise<void> {
    let rows: JournalRow[];
    try {
      rows = journal.listBySession(sessionId);
    } catch (error) {
      logger.error("会话断点恢复读取断点失败", {
        sessionId,
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const row of rows) {
      // 清理与筛选只有一份（journalKeep）：这里再抄一遍状态判断迟早会漂开
      if (!journalKeep(row)) continue;
      const approval = approvals.get(row.approvalId);
      const decision = approval === undefined ? null : readDecision(approval.status);
      if (decision === null) continue;
      const inflight = resuming.get(row.approvalId);
      if (inflight !== undefined) {
        // 同一条断点已经有一趟在跑：等它，别开第二趟
        await inflight;
        continue;
      }

      const blocker = resumeBlocker(row);
      if (blocker === "busy") {
        /**
         * 会话被**外部**回合占着（用户抢先发了消息、或另一次续跑正在跑）。
         * 这里不能空转等：占住会话的那件事收尾时会再触发一次恢复——用户回合走发消息 /
         * 重新生成路由的 finally（app.ts 那两处 recoverApprovedCheckpoints），
         * 计划补跑走 pumpTurnPlans 收尾那次交接（补跑不是回合，没有那个 finally）。
         * 文案也要说实话——现在是"等它结束就自动重试"，而不是要用户再重启一次。
         *
         * 走 continue 而不是 return，两件事：
         * 1. 「忙」是**会话级**的——这一条跑不了，同会话剩下的每一条也一样。可 return 会
         *    连"为什么没执行"都不写，那几条审批在界面上就是"已批准"却一直没动过操作、
         *    连个解释都没有；逐条写清原因才是这个模块的一贯口径。
         * 2. return 还会跳过尾巴上那次 pumpTurnPlans。忙的时候那次补跑确实什么都不做
         *    （它看到 running 还在就直接返回），但"出这个函数之前一定补过一次计划"
         *    是这里的出口约定，不该因为一个分支就破掉。
         *
         * continue 不会让同一条断点空转：这一趟就是对一份快照的**一次**遍历，走完就结束。
         * 真正的重试仍然由"占住会话的那件事收尾再触发恢复"或下次启动完成。
         */
        approvals.setResumeError(
          row.approvalId,
          "这个会话还在回复另一条消息，这个操作尚未执行。等它结束后会自动重试。",
        );
        continue;
      }
      if (blocker === "not_resumable") {
        approvals.setResumeError(
          row.approvalId,
          "操作已批准但没能执行：会话被删、Bot 被归档或网关没了。恢复 Bot / 配好网关后重启应用。",
        );
        continue;
      }

      const started = resumeApproval(row, decision);
      if (!started.ok) {
        approvals.setResumeError(row.approvalId, started.message);
        continue;
      }
      approvals.setResumeError(row.approvalId, null);
      logger.info("续跑已批准但未执行的断点", { approvalId: row.approvalId, sessionId: row.sessionId });
      /**
       * 串行的关键：等这一趟真的跑完再处理下一条。
       *
       * 不等的话同会话的第二条断点立刻撞上 busy，只写一句"重启应用会自动重试"——
       * 而用户已经按这句话重启过一次了。群聊里两只 Bot 同时等审批、用户都点了允许、
       * 进程被杀，重启后只有一只执行，就是这个现场。
       */
      await started.done;
      /**
       * 等这一趟补完计划再处理下一条断点。
       *
       * 续跑收尾会顺手补跑被跳过的群聊计划（见 resumeApproval 的 finally），
       * 而补跑会占住会话。不等的话下一条断点立刻撞 busy，又退回"下次重启再说"。
       */
      await pumpTurnPlans(sessionId);
    }
    // 没有断点可跑（或断点全被跳过）时也要补：启动扫描只排了链，没人替它补
    await pumpTurnPlans(sessionId);
  }

  /**
   * 启动恢复：上一次进程死在群聊回合中间时，把没轮到的参与者接着跑完。
   *
   * completed_ids 是"已经完整跑完这一轮"的事实：恢复时绝不重跑——
   * 那不仅是重复发言，还是重复花模型的钱。恢复失败标 failed 并留日志，
   * 下次启动不再反复试。
   */
  async function resumeTurnPlan(plan: TurnPlanRow): Promise<void> {
    if (running.has(plan.sessionId)) {
      // 同一会话已有恢复/回合在跑：保留 running，下次启动再补，别抢同一条消息流
      logger.warn("群聊回合暂不恢复：会话还在回复另一条消息", {
        planId: plan.id,
        sessionId: plan.sessionId,
      });
      return;
    }
    const session = deps.findLiveSession(plan.sessionId);
    if (!session) {
      turnPlans.markFailed(plan.id);
      logger.warn("群聊回合不恢复：会话已删除或归档", { planId: plan.id, sessionId: plan.sessionId });
      return;
    }
    const userMessage = messages.get(plan.userMessageId);
    const userText =
      userMessage?.parts.filter((p) => p.kind === "text").map((p) => p.content).join("") ?? "";
    if (!userMessage || userText === "") {
      turnPlans.markFailed(plan.id);
      logger.error("群聊回合不恢复：找不到原始用户消息", {
        planId: plan.id,
        sessionId: plan.sessionId,
        userMessageId: plan.userMessageId,
      });
      return;
    }

    /**
     * 委派回合的来源。byName 用 getAny：发起委派的 Bot 可能已经被归档，
     * 但"当初是它交办的"仍然要写对，历史卡片不能变成无名氏。
     */
    const delegation =
      plan.delegationDepth > 0 && plan.delegatedByAgentId !== null
        ? {
            byAgentId: plan.delegatedByAgentId,
            byName: agents.getAny(plan.delegatedByAgentId)?.name ?? "某位同事",
            reason: plan.delegationReason ?? "",
          }
        : undefined;
    /**
     * 委派回合的上下文截到委派者那条回复（含）：被委派者要能看到交办它的那句话，
     * 又看不到同波其他人的半截输出。老数据没有这一列时退回用户消息。
     */
    const historyUpToSeq = plan.delegationSourceSeq ?? userMessage.seq;
    /**
     * 委派回合的"用户原话"是委派者的回复正文：工具意图判断要按这次交代的活来，
     * 拿原始提问去猜可能完全不是同一件事。委派者只调了工具没有正文时退回原话。
     */
    const sourceMessage =
      delegation === undefined || plan.delegationSourceSeq === null
        ? null
        : (messages.listBySession(plan.sessionId, 1, plan.delegationSourceSeq).at(-1) ?? null);
    const replyUserText =
      sourceMessage === null
        ? userText
        : sourceMessage.parts
            .filter((p) => p.kind === "text")
            .map((p) => p.content)
            .join("") || userText;

    const remainingIds = plan.responderIds.filter((id) => !plan.completedIds.includes(id));
    if (remainingIds.length === 0) {
      // 完成名单已齐、状态还是 running：上一位完成者在写状态前被杀。补成 done，不重跑任何人。
      for (const id of plan.completedIds) turnPlans.markCompleted(plan.id, id);
      return;
    }

    /**
     * 停在等审批的参与者不能重新开一轮：turn_journal 已经存了它的完整现场，
     * 用户一点决定就从断点接着跑。这里再 runAssistantTurn 会生成第二条消息和
     * 第二张审批卡，用户点完还会发现同一件事被问了两遍。
     *
     * 这些参与者按"由断点接管"记进 completed：它们的续跑由 journal 负责，
     * 计划不需要再盯着；审批的挂起/失败会通过 /v1/approvals 正常暴露。
     */
    const waitingOnJournal = new Set<string>();
    try {
      for (const row of journal.listBySession(plan.sessionId)) {
        if (row.agentId === null) continue;
        /**
         * 只认**本轮之内**的断点。
         *
         * journal 没有"属于哪一轮"的列，但它记着断点所在的 assistant 消息 id：
         * 反查那条消息的 seq，排在本轮用户消息之后才说明这个断点是本轮产生的。
         * 不过滤的话，第 1 轮挂起未决的断点会把第 2 轮里同一只 Bot 当成"已由断点接管"
         * 记进 completed_ids——那只 Bot 在第 2 轮一次模型请求都没发，计划却变 done，
         * 这一轮永远补不回来。
         */
        const checkpointMessage = messages.get(row.messageId);
        if (checkpointMessage === null || checkpointMessage.seq <= userMessage.seq) continue;
        waitingOnJournal.add(row.agentId);
      }
    } catch (error) {
      // 断点读不出来时不能赌"重新跑一遍"：那可能让同一只 Bot 同时有两条在途回合
      turnPlans.markFailed(plan.id);
      logger.error("群聊回合不恢复：读取审批断点失败", {
        planId: plan.id,
        sessionId: plan.sessionId,
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const journalHandled = remainingIds.filter((id) => waitingOnJournal.has(id));
    if (journalHandled.length > 0) {
      for (const id of journalHandled) turnPlans.markCompleted(plan.id, id);
      logger.info("群聊回合恢复：参与者由审批断点接管", {
        planId: plan.id,
        sessionId: plan.sessionId,
        agents: journalHandled,
      });
    }
    const recoverableIds = remainingIds.filter((id) => !waitingOnJournal.has(id));
    if (recoverableIds.length === 0) return;

    // 参与者名单用库里的名字（归档的 Bot 也查得到名字，历史署名不能说"某位同事"）
    const groupParticipants = sessions
      .participants(plan.sessionId)
      .map((id) => agents.getAny(id))
      .filter((a): a is AgentRow => a !== null)
      .map((a) => ({ id: a.id, name: a.name }));
    const groupNote = `\n\n【群聊】这是一个群聊，参与者：${groupParticipants.map((p) => p.name).join("、")}。你只代表自己说话，不要替别人回答，也不要替别人做决定；其他同事的发言在历史里以「名字：」开头。${DELEGATION_HINT}`;

    // 不叫 tasks：那个名字在 buildApp 作用域里已经是任务中心台账了，遮蔽它迟早看错
    const pendingReplies: Array<{ agent: AgentRow; resolved: { provider: LlmProvider; model: string } }> = [];
    const skipped: string[] = [];
    for (const id of recoverableIds) {
      const agent = agents.get(id);
      if (agent === null) {
        skipped.push(id);
        continue;
      }
      const resolved = deps.pickModel(agent);
      if (resolved === null) {
        skipped.push(id);
        continue;
      }
      pendingReplies.push({ agent, resolved });
    }
    if (skipped.length > 0) {
      // Bot 被归档 / 网关没了：跳过并结束这个 plan，不无限重试
      turnPlans.markFailed(plan.id);
      logger.error("群聊回合恢复跳过部分参与者：Bot 已归档或网关不可用", {
        planId: plan.id,
        sessionId: plan.sessionId,
        skipped,
      });
    }

    const controller = new AbortController();
    running.set(plan.sessionId, controller);
    try {
      const failures = await runInPool(
        pendingReplies,
        GROUP_REPLY_CONCURRENCY,
        controller.signal,
        (task) =>
          bus.emit({ type: "agent.typing", sessionId: plan.sessionId, agentId: task.agent.id, active: true }),
        async (task) => {
          await deps.runAssistantTurn(deps.turnDeps(deps.tierFor(task.agent)), {
            sessionId: plan.sessionId,
            authorAgentId: task.agent.id,
            authorName: task.agent.name,
            groupParticipants,
            userText: replyUserText,
            provider: task.resolved.provider,
            model: task.resolved.model,
            systemPrompt: `${deps.systemPromptFor(task.agent)}${groupNote}`,
            signal: controller.signal,
            // 恢复也只能看到本波开始前的历史：崩溃时留下的半截回复同样不能进上下文。
            // 委派回合的上界是委派者那条回复（见上面的 historyUpToSeq）。
            historyUpToSeq,
            ...(delegation === undefined ? {} : { delegation }),
            // 重启后补跑的回合同样是后台的：别让它弹出来的审批按 1 小时过期（A4）
            background: true,
          });
          turnPlans.markCompleted(plan.id, task.agent.id);
        },
        (task) =>
          bus.emit({ type: "agent.typing", sessionId: plan.sessionId, agentId: task.agent.id, active: false }),
      );
      if (failures.length > 0) {
        turnPlans.markFailed(plan.id);
        logger.error("群聊回合恢复失败", {
          planId: plan.id,
          sessionId: plan.sessionId,
          detail: failures.map((e) => (e instanceof Error ? e.message : String(e))).slice(0, 3),
        });
      } else {
        logger.info("群聊回合已补跑剩余参与者", {
          planId: plan.id,
          sessionId: plan.sessionId,
          resumed: pendingReplies.map((task) => task.agent.id),
          skipped: skipped.length,
        });
      }
      const after = turnPlans.get(plan.id);
      if (after?.status === "running" && skipped.length === 0) {
        // 全部成功但状态没落 done：给最后一只的完成写一次兜底（markCompleted 幂等）
        for (const id of after.completedIds) turnPlans.markCompleted(plan.id, id);
      }
    } catch (error) {
      turnPlans.markFailed(plan.id);
      logger.error("群聊回合恢复失败", {
        planId: plan.id,
        sessionId: plan.sessionId,
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (running.get(plan.sessionId) === controller) running.delete(plan.sessionId);
    }
  }

  /** 启动时扫一遍没跑完的群聊回合计划。一个计划失败不阻塞其他会话。 */
  function recoverTurnPlans(): RecoveryScan {
    let rows: TurnPlanRow[];
    try {
      rows = turnPlans.listRunning();
    } catch (error) {
      // 一条坏计划不该让宿主起不来；恢复要完整名单，但启动扫描可以跳过并留日志。
      // 同样要把"没扫成"回给调用方（failed:1），否则启动日志只会说"已排队 0 个"
      logger.error("启动恢复扫描群聊回合计划失败", {
        detail: error instanceof Error ? error.message : String(error),
      });
      return { resumed: 0, failed: 1 };
    }
    /**
     * 走同一条按会话排队的恢复链，而不是直接 resumeTurnPlan。
     *
     * 直接起跑会和断点续跑抢会话：断点先占住，计划就只剩"下次启动再补"一条路。
     * 排进链里则天然有序——先续跑断点，再补这一轮的参与者，全在同一次启动内完成。
     */
    const sessionIds = new Set(rows.map((plan) => plan.sessionId));
    for (const sessionId of sessionIds) void recoverSession(sessionId);
    return { resumed: sessionIds.size, failed: 0 };
  }

  return { recoverApprovedCheckpoints, recoverTurnPlans, resumeBlocker, resumeApproval };
}
