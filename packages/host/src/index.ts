import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
  createMessagesRepo,
  createSessionsRepo,
  defaultMigrationsDir,
  migrate,
  openDb,
} from "@hibot/store";
import type { PermissionTier } from "@hibot/tools";
import { createMockProvider, createScriptedToolProvider, type LlmProvider } from "@hibot/llm";
import { buildApp, newToken } from "./app.js";
import { createEventBus } from "./events.js";

export type { EventBus, Subscriber } from "./events.js";
export { buildApp } from "./app.js";
export { runTurn } from "./turn.js";

export interface HostHandle {
  readonly origin: string;
  readonly token: string;
  readonly bus: ReturnType<typeof createEventBus>;
  readonly dbPath: string;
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

  const dbPath = options.inMemoryDb ? ":memory:" : join(dataDir, "hibot.db");
  const db = openDb(dbPath);

  const dir = migrationsDir();
  if (existsSync(dir)) migrate(db, dir);

  const sessions = createSessionsRepo(db);
  const messages = createMessagesRepo(db);
  const approvals = createApprovalsRepo(db);
  const grants = createGrantsRepo(db);
  const audit = createAuditRepo(db);
  approvals.expireStale();
  grants.purgeExpired();
  const bus = createEventBus();

  const workspaceRoot = options.workspaceRoot ?? join(dataDir, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });

  const app = buildApp({
    token,
    startedAt: Date.now(),
    version,
    bus,
    sessions,
    messages,
    approvals,
    grants,
    audit,
    provider: options.provider ?? providerFromEnv(),
    defaultModel: options.defaultModel ?? "mock-model",
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    workspaceRoot,
    tier: options.tier ?? "workspace",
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

  return {
    origin: `http://127.0.0.1:${port}`,
    token,
    bus,
    dbPath,
    async close() {
      bus.closeAll();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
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
function providerFromEnv(): LlmProvider {
  const script = process.env.HIBOT_MOCK_SCRIPT;
  return script ? createScriptedToolProvider(script) : createMockProvider();
}

function defaultHome(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ".";
  return join(home, ".hibot");
}
