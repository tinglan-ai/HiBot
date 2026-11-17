import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  createAgentsRepo,
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
  createJournalRepo,
  createMessagesRepo,
  createPersonaRepo,
  createSessionsRepo,
  createTaskRunsRepo,
  createTurnPlansRepo,
  createUsageRepo,
  defaultMigrationsDir,
  migrate,
  openDb,
  schemaVersion,
} from "@hibot/store";
import { createJobService, type PermissionTier } from "@hibot/tools";
import { createFailOnceProvider, createMockProvider, createScriptedToolProvider, type LlmProvider } from "@hibot/llm";
import { buildApp, newToken } from "./app.js";
import { createAvatarStore } from "./avatars.js";
import { createEventBus } from "./events.js";
import { createLogger, type Logger } from "./logger.js";
import { createModelCatalog } from "./model-catalog.js";
import { createModelRuntime } from "./model-runtime.js";
import { createMemorySecretBox, createSecretStore, type SecretBox } from "./secrets.js";
import { recordSettledJob } from "./tasks.js";

export type { EventBus, Subscriber } from "./events.js";
export type { Logger } from "./logger.js";
export { createLogger } from "./logger.js";
export type { SecretBox } from "./secrets.js";
export type { ModelCatalog, ModelList } from "./model-catalog.js";
export type { ModelRuntime } from "./model-runtime.js";
export { buildApp } from "./app.js";
export { runTurn } from "./turn.js";
export { AvatarValidationError, createAvatarStore, type AvatarStore } from "./avatars.js";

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
  /** 权限档位快照。默认工作区档（可读可写工作区，越界要审批） */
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
}

/** 迁移文件位置：由 store 包自己解析，宿主不猜路径 */
function migrationsDir(): string {
  return defaultMigrationsDir();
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
  // 任务中心：上一个宿主的进程已经没了，它留下的 running 任务只能标 interrupted。
  // 不能保留 running：JobService 是内存的，新进程里根本没有那条命令。
  const tasks = createTaskRunsRepo(db);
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
  // 上一个进程的等待者已经不存在了，但"等待者没了"不等于"这个回合没救了"：
  // 有断点的转 suspended，决定一到就从断点续跑；没断点的才真的只能标超时。
  approvals.reclaimPending();
  grants.purgeExpired();
  const bus = createEventBus();

  const workspaceRoot = options.workspaceRoot ?? join(dataDir, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });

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

  // 显式注入 > 环境变量脚本 > 用户在设置里配的模型
  const injected = options.provider ?? providerFromEnv();
  // 【仅测试】HIBOT_FAIL_AGENTS 让前几次 GET /v1/agents 返回 500。
  // E2E 靠它复现"启动时拉列表失败"的假空态；产品代码从不设置这个变量，
  // 也没有任何界面入口能打开它——它只是把一条真实存在的失败路径变成可复现的。
  const agentsFailures = agentsFailuresFromEnv();

  const app = buildApp({
    token,
    startedAt: Date.now(),
    version,
    bus,
    sessions,
    agents,
    personaVersions,
    avatars,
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
    ...(injected ? { provider: injected } : {}),
    defaultModel: options.defaultModel ?? "mock-model",
    dbVersion: schemaVersion(db),
    model,
    modelCatalog,
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    workspaceRoot,
    dataDir,
    tier: options.tier ?? "workspace",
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
    tier: options.tier ?? "workspace",
    // 只说"用哪种模型来源"，绝不记 baseURL 以外的东西，更不记密钥
    modelSource: injected ? "injected" : "user-config",
  });

  return {
    origin: `http://127.0.0.1:${port}`,
    token,
    bus,
    dbPath,
    logger,
    async close() {
      logger.info("宿主正在关闭");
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
 * 工具调用，才能把"审批 → 执行 → 收尾"整条链路跑出来。只支持这一种脚本，
 * 够用就行——不为测试长出一套配置系统。
 */
function providerFromEnv(): LlmProvider | undefined {
  const raw = process.env.HIBOT_MOCK_SCRIPT?.trim();
  if (!raw) return undefined;
  // fail_once:<脚本>：第一次请求抛错、之后按脚本正常回。专门给内联重试的 E2E 用
  const failOnce = raw.startsWith("fail_once:");
  const script = failOnce ? raw.slice("fail_once:".length) : raw;
  // "echo" 就是原来的回显 mock：E2E 里不调工具的那些用例用它
  const base = script === "echo" ? createMockProvider() : createScriptedToolProvider(script);
  const provider = failOnce ? createFailOnceProvider(base) : base;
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
