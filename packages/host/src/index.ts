import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createMessagesRepo, createSessionsRepo, defaultMigrationsDir, migrate, openDb } from "@hibot/store";
import { createMockProvider, type LlmProvider } from "@hibot/llm";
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
  const bus = createEventBus();

  const app = buildApp({
    token,
    startedAt: Date.now(),
    version,
    bus,
    sessions,
    messages,
    provider: options.provider ?? createMockProvider(),
    defaultModel: options.defaultModel ?? "mock-model",
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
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

function defaultHome(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ".";
  return join(home, ".hibot");
}
