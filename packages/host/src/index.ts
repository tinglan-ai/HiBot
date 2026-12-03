import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  createAgentsRepo,
  createAgentSkillsRepo,
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
  createFileSnapshotsRepo,
  createGroupSummariesRepo,
  createJournalRepo,
  createMemoryService,
  createMessagesRepo,
  createPersonaRepo,
  createRulesRepo,
  createSessionsRepo,
  createTaskRunsRepo,
  createTransferRepo,
  createTurnPlansRepo,
  createUsageRepo,
  defaultMigrationsDir,
  migrate,
  openDb,
  schemaVersion,
} from "@hibot/store";
import { createJobService, type PermissionTier } from "@hibot/tools";
import {
  createDelegationMockProvider,
  createFailOnceProvider,
  createMockProvider,
  createScriptedToolProvider,
  type LlmProvider,
} from "@hibot/llm";
import { buildApp, newToken } from "./app.js";
import { createAvatarStore } from "./avatars.js";
import { readGlobalTier } from "./config.js";
import { planStuckToolRepairs, type StuckToolPart } from "./crash-safety.js";
import { createEventBus } from "./events.js";
import { createSummaryMockProvider } from "./group-summary.js";
import { createLogger, type Logger } from "./logger.js";
import { pruneTaskArtifacts } from "./routes/task-steps.js";
import { createModelCatalog } from "./model-catalog.js";
import { createImageProvider } from "./image-provider.js";
import { createModelRuntime } from "./model-runtime.js";
import { createMemorySecretBox, createSecretStore, type SecretBox } from "./secrets.js";
import { recordSettledJob } from "./tasks.js";
import type { RuleScheduler } from "./rules.js";

export type { EventBus, Subscriber } from "./events.js";
export type { Logger } from "./logger.js";
export { createLogger } from "./logger.js";
export type { SecretBox } from "./secrets.js";
export type { ModelCatalog, ModelList } from "./model-catalog.js";
export type { ModelRuntime } from "./model-runtime.js";
export { buildApp } from "./app.js";
export { validatePortableZip, type PortableZipCheck, type PortableZipError } from "./update-zip.js";
export { runTurn } from "./turn.js";
export { readContextSettings, writeContextSettings, type ContextSettings } from "./context-settings.js";
export { compactionPrompt, estimatePromptTokens, planCompaction } from "./compaction.js";
export { AvatarValidationError, createAvatarStore, type AvatarStore } from "./avatars.js";
export { createBlobStore, type BlobStore } from "./blobs.js";
export { ImageGenError, createImageProvider, type ImageProvider } from "./image-provider.js";
export { EMPTY_IMAGE_CONFIG, readImageConfig, writeImageConfig, type ImageConfig } from "./image-config.js";
// 待装标记的读写导出：安装器（Electron 的 --install-mode 分支）要读同一个文件。
// 格式只在这里定义一次——两边各写一份迟早会漂，而漂了的后果是更新装不上。
export {
  PENDING_TTL_MS,
  UPDATE_PENDING_FILE,
  UPDATE_READY_FILE,
  clearPending,
  clearReady,
  hashFile,
  pendingPath,
  readPending,
  readReady,
  readyPath,
  writePending,
  writeReady,
  type PendingUpdate,
} from "./update-apply.js";

export interface HostHandle {
  readonly origin: string;
  readonly token: string;
  readonly bus: ReturnType<typeof createEventBus>;
  readonly dbPath: string;
  /** 宿主日志（已脱敏、已轮转）。宿主自己写，也允许调用方补几条 */
  readonly logger: Logger;
  close(): Promise<void>;
}

export interface StartHostOptions {
  port?: number;
  version?: string;
  token?: string;
  /** 数据目录。默认 `~/.hibot` */
  dataDir?: string;
  /** 内存库（测试用） */
  inMemoryDb?: boolean;
  provider?: LlmProvider;
  defaultModel?: string;
  systemPrompt?: string;
  /** 工具的文件边界。默认 <dataDir>/workspace */
  workspaceRoot?: string;
  /**
   * 启动默认档位。默认工作区档（可读可写工作区，越界要审批）。
   *
   * 它只是"没配置时的兜底"：用户在设置 → 权限 里改过之后，以 permission.json 为准，
   * 而那边改完当场生效、连重启都不用（见 buildApp 里的全局档位）。
   */
  tier?: PermissionTier;
  /**
   * 密钥加解密能力。
   *
   * Electron 主进程注入 safeStorage（Windows DPAPI / macOS Keychain）；
   * 不注入时用内存盒——密钥不落盘，重启后要重配。这让 host 可以脱离 Electron 跑（ADR-0002）。
   */
  secretBox?: SecretBox;
  /** 日志级别。默认 info；排障时用 HIBOT_LOG_LEVEL=debug */
  logLevel?: string;
  /**
   * 启动安装器并退出（自动更新的最后一步）。
   *
   * 由桌面主进程注入：它知道自己在哪个目录、pid 是多少，也知道装完要拉起哪个 exe。
   * 不注入时（宿主单独跑 / 测试）POST /v1/update/apply 会如实说装不了。
   */
  applyUpdate?: (input: { setupPath: string; version: string }) => Promise<void>;
}

/** 迁移文件位置：由 store 包自己解析，宿主不猜路径 */
function migrationsDir(): string {
  return defaultMigrationsDir();
}

/**
 * 启动修补：上一个进程死在工具调用中间时，库里留着一张永远转圈的工具卡。
 *
 * 为什么会留下：工具卡的收尾（改状态、写审计、发事件）发生在命令跑完/文件写完**之后**，
 * 进程一死，"之后"就不存在了。而这张卡不属于任何人——没有断点就不会有回合把它接上，
 * 用户重启多少次看到的都是同一条"运行中"。这是最像功能的一条谎：它看着还在干活。
 *
 * 有断点的消息整条跳过：那条回合是真的停在那里等用户点审批，卡片的"运行中"是事实
 * （判定在 crash-safety）。断点读不出来（坏 JSON）时整批不修——宁可留一张转圈的卡，
 * 也不能把一条还在等审批的回合标成失败。
 */
function repairInterruptedToolCards(deps: {
  messages: ReturnType<typeof createMessagesRepo>;
  journal: ReturnType<typeof createJournalRepo>;
  logger: Logger;
}): void {
  let stuck: StuckToolPart[] = [];
  try {
    stuck = deps.messages.listStuckToolParts();
  } catch (error) {
    deps.logger.warn("读取残留工具卡失败，跳过启动修补", {
      detail: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (stuck.length === 0) return;

  let parked: string[] = [];
  try {
    parked = deps.journal.listAll().map((row) => row.messageId);
  } catch (error) {
    deps.logger.warn("断点读不出来，跳过启动修补", {
      detail: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  const repairs = planStuckToolRepairs(stuck, parked);
  for (const repair of repairs) deps.messages.setPartContent(repair.partId, repair.content);
  if (repairs.length > 0) {
    deps.logger.info("修补了上次没跑完的工具卡", { repaired: repairs.length, candidates: stuck.length });
  }
}

/** 预热一轮最多刷几批（每批 500 行，见 store 的 search.ts） */
const WARMUP_BATCHES = 20;

/**
 * 启动后的空闲回填要用的那几样，只取用得着的：测试可以塞一个会抛的桩，
 * 不必造出一整个 repo。
 */
export interface SearchWarmupDeps {
  messages: {
    syncSearchIndex(options?: { maxBatches?: number }): { done: boolean; remaining: number };
  };
  logger: Pick<Logger, "warn">;
}

/**
 * 把升级前积下来的存量正文分批刷进搜索索引（启动后的空闲时间做）。
 *
 * 为什么不在启动时一次刷完、也不在第一次搜索时刷：
 * 10 万条实测 2.0–2.1s，无论花在"启动"还是"第一次搜索"上，用户都实实在在卡两秒。
 * 所以这里 **不 await、不阻塞开窗**，把回填摊到启动后的空闲时间里：
 * 每批 500 行（约 10ms），批之间让出事件循环，界面与搜索请求随时能插进来。
 *
 * 为什么先让出再刷第一批：调用方在监听成功之后才调它，
 * 但那时开窗、首帧这些事还排在事件循环里——先把队让出去，别抢在它们前面。
 *
 * 为什么任何异常只记一条 warn：回填失败不影响应用使用。搜索在队列没刷空时
 * 整体退回 LIKE（见 store 的 messages.search），慢一点但结果一条不少；
 * 下一次搜索还会顺手再推一批，等于自愈。
 */
export async function warmUpSearchIndex(deps: SearchWarmupDeps): Promise<void> {
  let lastRemaining = Number.MAX_SAFE_INTEGER;
  try {
    for (;;) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const progress = deps.messages.syncSearchIndex({ maxBatches: WARMUP_BATCHES });
      if (progress.done) return;
      /*
       * 队列没见少：要么有人一直在写（流式回复正在流），要么登记刷不掉。
       * 别在这里空转烧 CPU——剩下的交给下一次搜索按需刷，不会丢结果。
       */
      if (progress.remaining >= lastRemaining) return;
      lastRemaining = progress.remaining;
    }
  } catch (error) {
    deps.logger.warn("搜索索引预热没跑完（搜索会先用 LIKE 兜底，不影响使用）", {
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 启动宿主。
 *
 * **硬约束（ADR-0002）**：这个文件不许 import 任何 `electron`。
 * 它是"能脱离 Electron 运行"的物理保证——不是靠自觉。
 */
export async function startHost(options: StartHostOptions = {}): Promise<HostHandle> {
  const token = options.token ?? newToken();
  const version = options.version ?? "0.1.0";

  const dataDir = options.dataDir ?? join(process.env.HIBOT_HOME ?? defaultHome(), "");
  if (!options.inMemoryDb) mkdirSync(dataDir, { recursive: true });

  const logger = createLogger({
    dir: join(dataDir, "logs"),
    ...(options.logLevel ?? process.env.HIBOT_LOG_LEVEL
      ? { level: options.logLevel ?? process.env.HIBOT_LOG_LEVEL ?? "info" }
      : {}),
  });

  const dbPath = options.inMemoryDb ? ":memory:" : join(dataDir, "hibot.db");
  const db = openDb(dbPath);

  const dir = migrationsDir();
  if (existsSync(dir)) migrate(db, dir);

  const sessions = createSessionsRepo(db);
  const agents = createAgentsRepo(db);
  // 迁移已经种过默认 Bot；这里再兜一次，用户把库搞坏了应用也能起来
  agents.ensureDefault();
  const messages = createMessagesRepo(db);
  const approvals = createApprovalsRepo(db);
  const grants = createGrantsRepo(db);
  const audit = createAuditRepo(db);
  const personaVersions = createPersonaRepo(db);
  // 回合断点：等审批时落现场，重启后靠它续跑（HIB-064）
  const journal = createJournalRepo(db);
  // 群聊回合计划：重启后补齐没轮到的参与者，已回完的人不重跑
  const turnPlans = createTurnPlansRepo(db);
  // 用量台账：每轮回一条，用量页与任务详情都从这里读
  const usage = createUsageRepo(db);
  // 群聊摘要：一个会话只留最新一份，跨重启复用（重复生成是覆盖）
  const groupSummaries = createGroupSummariesRepo(db);
  const transfer = createTransferRepo(db);
  // 任务中心：上一个宿主的进程已经没了，它留下的 running 任务只能标 interrupted。
  // 不能保留 running：JobService 是内存的，新进程里根本没有那条命令。
  const tasks = createTaskRunsRepo(db);
  // 定时规则（PRD E7）：到点自己干活的那张表
  const rules = createRulesRepo(db);
  const skills = createAgentSkillsRepo(db);
  // 文件快照（B0「撤销这一轮」）：一卷一卷地记下这一轮改了哪些文件，撤销按卷回放
  const fileSnapshots = createFileSnapshotsRepo(db);
  const interrupted = tasks.interruptRunning();
  if (interrupted > 0) {
    /**
     * 这里**故意不自动续跑**。
     *
     * interrupted 的命令可能已经改了文件（装了一半依赖、推了一半分支），
     * 自动重跑等于把那些副作用再做一遍，而且没人看着。续跑入口是任务中心里
     * 那颗「再跑一次」（POST /v1/tasks/:id/resume），必须由用户点一下——
     * 启动日志只负责告诉他"有 N 条被打断了、去哪接着跑"。
     */
    logger.info("上次退出时有后台任务没跑完，已标记为中断（可在任务中心点「再跑一次」）", {
      count: interrupted,
    });
  }
  repairInterruptedToolCards({ messages, journal, logger });
  // 上一个进程的等待者已经不存在了，但"等待者没了"不等于"这个回合没救了"：
  // 有断点的转 suspended，决定一到就从断点续跑；没断点的才真的只能标超时。
  approvals.reclaimPending();
  grants.purgeExpired();
  const bus = createEventBus();

  const workspaceRoot = options.workspaceRoot ?? join(dataDir, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });

  /**
   * 全局档位：配置文件优先，没有（或文件坏了）才用启动参数。默认仍是「工作区」——
   * 升级上来的用户不会因为这次改动被悄悄放宽到「完全」。
   *
   * 这里读一遍只是为了下面那条启动日志说真话；真正生效的值由 buildApp 自己再读，
   * 这样它被单独构造（单测）时行为也一样，不必依赖调用方先算好。
   */
  const startupTier = readGlobalTier(dataDir) ?? options.tier ?? "workspace";

  // 密钥库跟着数据目录走；没有注入盒时用内存盒（密钥不落盘，重启后重配）
  const secretBox = options.secretBox ?? createMemorySecretBox();
  const secrets = createSecretStore({ dataDir, box: secretBox });
  const model = createModelRuntime({ dataDir, secrets });
  // 模型清单缓存与网关配置同目录：换密钥/改地址时缓存键自动失效
  const modelCatalog = createModelCatalog({ dataDir, secrets });
  const jobs = createJobService();
  // job 结束（成功/失败/停止/超时）时把任务台账改成终态。库可能在关闭时先关，
  // 那时写入会抛——进程都要退了，下个启动会把它标 interrupted，记日志就够。
  jobs.onSettled((job) => {
    try {
      recordSettledJob(tasks, job);
    } catch (error) {
      logger.warn("任务终态未写入（宿主可能正在关闭）", {
        jobId: job.id,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  });
  // 头像 blob 跟数据目录走：内容寻址，备份时整目录拷贝即可
  const avatars = createAvatarStore(join(dataDir, "blobs"));
  // 生图走另一个网关（它没有 chat/completions）。密钥仍在同一个 SecretStore 里
  const image = createImageProvider({ dataDir, secrets });
  /**
   * 长期记忆（《10-架构/03》§5）：一个 Bot 一个 Markdown 文件，跟数据目录走。
   *
   * 放在 dataDir 下面而不是别处：用户"备份/搬家"只要拷这一个目录，
   * 记忆跟着库与密钥一起走，不会出现"机器人还在、它记得的东西没了"。
   */
  const memory = createMemoryService(dataDir);

  // 显式注入 > 环境变量脚本 > 用户在设置里配的模型
  const injected = options.provider ?? providerFromEnv();
  // 【仅测试】HIBOT_FAIL_AGENTS 让前几次 GET /v1/agents 返回 500。
  // E2E 靠它复现"启动时拉列表失败"的假空态；产品代码从不设置这个变量，
  // 也没有任何界面入口能打开它——它只是把一条真实存在的失败路径变成可复现的。
  const agentsFailures = agentsFailuresFromEnv();

  // 调度器由 buildApp 内部造（它要复用那里的回合链路），这里只拿回句柄管生命周期
  let ruleScheduler: RuleScheduler | null = null;

  const app = buildApp({
    token,
    startedAt: Date.now(),
    version,
    bus,
    sessions,
    agents,
    skills,
    homeDir: dataDir,
    personaVersions,
    avatars,
    image,
    memory,
    messages,
    approvals,
    grants,
    audit,
    journal,
    turnPlans,
    logger,
    jobs,
    tasks,
    usage,
    groupSummaries,
    transfer,
    rules,
    fileSnapshots,
    // 启动时就把定时器定到最近的一条：到点自己干活，不靠用户点任何东西
    onRuleScheduler: (scheduler) => {
      ruleScheduler = scheduler;
      scheduler?.start();
    },
    ...(injected ? { provider: injected } : {}),
    defaultModel: options.defaultModel ?? "mock-model",
    dbVersion: schemaVersion(db),
    model,
    modelCatalog,
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    ...(options.applyUpdate === undefined ? {} : { applyUpdate: options.applyUpdate }),
    workspaceRoot,
    dataDir,
    tier: startupTier,
    ...(agentsFailures > 0 ? { agentsFailures } : {}),
  });

  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: options.port ?? 0 });

  const port = await new Promise<number>((done, fail) => {
    server.once("error", fail);
    server.once("listening", () => {
      const addr = server.address();
      if (typeof addr === "object" && addr) done(addr.port);
      else fail(new Error("宿主未能取得监听端口"));
    });
  });

  logger.info("宿主已启动", {
    port,
    version,
    dataDir,
    workspaceRoot,
    tier: startupTier,
    // 只说"用哪种模型来源"，绝不记 baseURL 以外的东西，更不记密钥
    modelSource: injected ? "injected" : "user-config",
  });

  /*
   * 健康检查会报"搜索走 fts5 还是 like"，而那个值第一次读要查库。
   * 在这里**同步**先解析一次，把结果塞进仓储自己的缓存：此后再问只是读内存。
   *
   * 为什么必须在监听之前把它算完：渲染器一连上就会打 /v1/health，若那时库正被
   * 别的进程锁着（崩溃测试里就有一个用例故意 BEGIN IMMEDIATE），这次查询要等满
   * busy_timeout → 健康检查超时 → 界面判"离线" → 消息进排队队列发不出去。
   * 用户看到"未连接"，而真相是"库被锁了、网络好得很"。
   */
  messages.searchMode();

  /*
   * 存量回填挪到空闲时间：宿主已经在监听、窗口能开了，这时候才开始一批一批刷。
   * **故意不 await**——等它跑完等于把那 2 秒挪到启动上，用户感知一样差。
   * 异常已经在 warmUpSearchIndex 里吞成一条 warn，不会影响启动；
   * 关库时如果它还在跑，sync 会抛、被吞掉，logger 已关则 warn 是空操作。
   */
  void warmUpSearchIndex({ messages, logger });
  const artifactPrune = setImmediate(() => pruneTaskArtifacts({ tasks, logger, dataDir }));

  return {
    origin: `http://127.0.0.1:${port}`,
    token,
    bus,
    dbPath,
    logger,
    async close() {
      clearImmediate(artifactPrune);
      logger.info("宿主正在关闭");
      // 先停定时器：库马上要关，到点触发的规则只会在日志里刷一串写入失败
      ruleScheduler?.stop();
      // 先把还在跑的命令杀掉：应用都退了，后台不该还有东西在改用户的文件
      jobs.stopAll();
      bus.closeAll();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
      await logger.close();
    },
  };
}

/**
 * 模型来源。
 *
 * 默认是回显 mock（生产行为不变）；E2E 通过 HIBOT_MOCK_SCRIPT 让模型发起一次
 * 工具调用，才能把"审批 → 执行 → 收尾"整条链路跑出来。delegate 是委派链路的
 * 专用替身（见 createDelegationMockProvider），除此之外只支持工具调用脚本，
 * 够用就行——不为测试长出一套配置系统。
 */
function providerFromEnv(): LlmProvider | undefined {
  const raw = process.env.HIBOT_MOCK_SCRIPT?.trim();
  if (!raw) return undefined;
  // fail_once:<脚本>：第一次请求抛错、之后按脚本正常回。专门给内联重试的 E2E 用
  const failOnce = raw.startsWith("fail_once:");
  const script = failOnce ? raw.slice("fail_once:".length) : raw;
  // "echo" 就是原来的回显 mock：E2E 里不调工具的那些用例用它
  // "summary" 在回显之外还认得出摘要请求（回固定 JSON）：群聊摘要的 E2E 要断言
  // "模型给的一句话与要点真的画在面板上了"，而纯回显只能走到降级那条路
  const base =
    script === "echo" || script === "summary"
      ? createMockProvider()
      : script === "delegate"
        ? createDelegationMockProvider()
        : createScriptedToolProvider(script);
  const scripted = script === "summary" ? createSummaryMockProvider(base) : base;
  const provider = failOnce ? createFailOnceProvider(scripted) : scripted;
  /**
   * 仅测试用的节流：mock 瞬间回完，"正在输入"只活几毫秒，E2E 根本抓不到。
   * 默认 0，生产路径完全不经过这里（没有 HIBOT_MOCK_SCRIPT 时连 mock 都不创建）。
   */
  const delayMs = Number(process.env.HIBOT_MOCK_DELAY_MS ?? "");
  if (!Number.isFinite(delayMs) || delayMs <= 0) return provider;
  return {
    id: provider.id,
    async *chat(request) {
      for await (const event of provider.chat(request)) {
        await new Promise((done) => setTimeout(done, delayMs));
        yield event;
      }
    },
  };
}

/**
 * 【仅测试】启动时让 /v1/agents 先失败几次。
 *
 * 只认正整数；坏值当 0（生产行为不变）。上限 5：再多也不是"一次网络抖动"了，
 * 那会让人以为应用真的坏了。
 */
function agentsFailuresFromEnv(): number {
  const raw = process.env.HIBOT_FAIL_AGENTS?.trim();
  if (!raw) return 0;
  const count = Number(raw);
  if (!Number.isInteger(count) || count <= 0) return 0;
  return Math.min(count, 5);
}

function defaultHome(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ".";
  return join(home, ".hibot");
}
