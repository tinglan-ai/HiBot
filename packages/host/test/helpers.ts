import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "@hibot/store";
import {
  createAgentsRepo,
  createAgentSkillsRepo,
  createApprovalsRepo,
  createFileSnapshotsRepo,
  createMemoryService,
  createAuditRepo,
  createGrantsRepo,
  createJournalRepo,
  createMessagesRepo,
  createPersonaRepo,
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
import { createMockProvider, type LlmEvent, type LlmProvider } from "@hibot/llm";
import { createJobService, type PermissionTier } from "@hibot/tools";
import { buildApp } from "../src/app.js";
import { createAvatarStore } from "../src/avatars.js";
import { createEventBus } from "../src/events.js";
import { createImageProvider } from "../src/image-provider.js";
import { createLogger } from "../src/logger.js";
import { createModelCatalog, type ModelCatalog } from "../src/model-catalog.js";
import { createModelRuntime, type ModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";
import { recordSettledJob } from "../src/tasks.js";

export const TOKEN = "test-token";
export const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

export interface HostOptions {
  /** null = 故意不注入，用来测"用户没配模型"这条真实路径 */
  provider?: LlmProvider | null;
  tier?: PermissionTier;
  workspaceRoot?: string;
  /** 配置与密钥落盘的目录。默认与 workspaceRoot 同一个临时目录 */
  dataDir?: string;
  /** 自定义模型运行时（指向假网关时用） */
  modelRuntime?: ModelRuntime;
  /** 自定义模型清单（复用同一套密钥时用；不传就按 dataDir 新建） */
  modelCatalog?: ModelCatalog;
  /** 【仅测试】让 GET /v1/agents 的前 N 次请求返回 500（假空态用例） */
  agentsFailures?: number;
  /**
   * 生图网关的替身。**不给就一律抛错**：测试里一次都不许真的打到生图网关（一张图是真钱）。
   */
  imageFetch?: typeof fetch;
  /**
   * 复用已有的库而不是新开一份。
   *
   * 只有"模拟重启"用得上：新进程读的是同一个库文件，内存里那些等待者与取消器
   * 才是真正消失的东西。不传就每次一份干净的内存库。
   */
  db?: Db;
}

/** 一套完整装配，测试只关心自己那部分。 */
export function makeHost(options: HostOptions = {}) {
  const db = options.db ?? openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const sessions = createSessionsRepo(db);
  const agents = createAgentsRepo(db);
  agents.ensureDefault();
  const skills = createAgentSkillsRepo(db);
  const messages = createMessagesRepo(db);
  const approvals = createApprovalsRepo(db);
  const grants = createGrantsRepo(db);
  const audit = createAuditRepo(db);
  const personaVersions = createPersonaRepo(db);
  const fileSnapshots = createFileSnapshotsRepo(db);
  const journal = createJournalRepo(db);
  const turnPlans = createTurnPlansRepo(db);
  const tasks = createTaskRunsRepo(db);
  // 与真实宿主一致：复用同一个库文件模拟重启时，上一个进程的 running 任务必须转中断
  tasks.interruptRunning();
  const usage = createUsageRepo(db);
  const transfer = createTransferRepo(db);
  const bus = createEventBus({ heartbeatMs: 60_000 });
  const workspaceRoot = options.workspaceRoot ?? mkdtempSync(join(tmpdir(), "hibot-ws-"));
  const dataDir = options.dataDir ?? workspaceRoot;
  const secrets = createSecretStore({ dataDir, box: createMemorySecretBox() });
  const model = options.modelRuntime ?? createModelRuntime({ dataDir, secrets });
  const modelCatalog = options.modelCatalog ?? createModelCatalog({ dataDir, secrets });
  // 用真实 logger 但静音：接线本身出错（比如字段序列化抛异常）测试会炸出来，
  // 又不会给每次跑测试攒一堆日志文件
  const logger = createLogger({ dir: join(dataDir, "logs"), level: "silent" });
  const jobs = createJobService();
  jobs.onSettled((job) => {
    try {
      recordSettledJob(tasks, job);
    } catch {
      // 测试收尾时库可能先关；模拟重启的用例会在下一次 makeHost 里重新标中断
    }
  });
  const avatars = createAvatarStore(join(dataDir, "blobs"));
  /**
   * 生图：**测试里一次都不许真的打到网关**（一张图是真钱）。
   * 设置接口不发请求，所以这条假 fetch 只会在"有人不小心让测试真去生图"时炸出来。
   */
  const image = createImageProvider({
    dataDir,
    secrets,
    fetchImpl:
      options.imageFetch ??
      (async () => {
        throw new Error("测试里不许真的调生图网关");
      }),
  });
  // 记忆跟数据目录走（与真实宿主一致）：一份 makeHost 一个独立的记忆目录，
  // 模拟重启时复用同一个 dataDir 就能看到"记忆还在"
  const memory = createMemoryService(dataDir);

  const app = buildApp({
    token: TOKEN,
    startedAt: Date.now() - 1000,
    version: "0.1.0",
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
    tasks,
    usage,
    transfer,
    fileSnapshots,
    ...(options.provider === null ? {} : { provider: options.provider ?? createMockProvider() }),
    defaultModel: "mock-model",
    dbVersion: schemaVersion(db),
    model,
    modelCatalog,
    logger,
    jobs,
    workspaceRoot,
    dataDir,
    tier: options.tier ?? "workspace",
    ...(options.agentsFailures === undefined ? {} : { agentsFailures: options.agentsFailures }),
  });

  return {
    app,
    memory,
    bus,
    sessions,
    agents,
    skills,
    messages,
    approvals,
    grants,
    audit,
    personaVersions,
    journal,
    fileSnapshots,
    turnPlans,
    tasks,
    usage,
    transfer,
    model,
    modelCatalog,
    secrets,
    logger,
    jobs,
    avatars,
    image,
    db,
    workspaceRoot,
    dataDir,
  };
}

/** 按轮次返回固定事件序列的 provider：第 n 次 chat() 用 rounds[n]。 */
export function scriptedProvider(rounds: LlmEvent[][]): LlmProvider {
  let call = 0;
  return createMockProvider(() => {
    const script = rounds[Math.min(call, rounds.length - 1)] ?? [];
    call += 1;
    return script;
  });
}

/** 构造一次工具调用的事件序列（模型说要调某个工具）。 */
export function toolCallEvents(id: string, name: string, args: unknown): LlmEvent[] {
  return [
    { type: "tool_call_start", index: 0, id, name },
    { type: "tool_call_delta", index: 0, argumentsDelta: JSON.stringify(args) },
    { type: "tool_call_end", index: 0 },
    { type: "done", finishReason: "tool_calls" },
  ];
}

/** 每 20ms 吐一个 token 的慢模型：用来验证"停止"是真的停了，而不是等它自己跑完。 */
export function slowProvider(tokens = 100): LlmProvider {
  return {
    id: "slow",
    async *chat() {
      for (let i = 0; i < tokens; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        yield { type: "text_delta", text: "t" };
      }
      yield { type: "done", finishReason: "stop" };
    },
  };
}

export const textEvents = (text: string): LlmEvent[] => [
  { type: "text_delta", text },
  { type: "usage", inputTokens: 10, outputTokens: 5 },
  { type: "done", finishReason: "stop" },
];

export async function createSession(
  app: ReturnType<typeof makeHost>["app"],
  agentId = "default",
): Promise<string> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId }),
  });
  const { session } = (await res.json()) as { session: { id: string } };
  return session.id;
}

/** 等到某个事件出现（事件是 SSE 文本，按行找）。 */
export async function waitForEvent(
  events: string[],
  predicate: (all: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const all = events.join("");
    if (predicate(all)) return all;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待事件超时。已收到：${events.join("").slice(-800)}`);
}
