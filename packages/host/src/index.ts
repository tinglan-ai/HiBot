import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { buildApp } from "./app.js";
import { createEventBus } from "./events.js";

export type { EventBus, Subscriber } from "./events.js";
export { buildApp } from "./app.js";

export interface HostHandle {
  readonly origin: string;
  readonly token: string;
  readonly bus: ReturnType<typeof createEventBus>;
  close(): Promise<void>;
}

export interface StartHostOptions {
  port?: number;
  version?: string;
  /** 测试时注入固定 token，避免每次断言都要读返回值 */
  token?: string;
}

/**
 * 启动宿主。
 *
 * **硬约束（ADR-0002）**：这里不许 import 任何 `electron`。
 * 它是"能脱离 Electron 运行"的物理保证——不是靠自觉，是靠这个文件里没有那个 import。
 */
export async function startHost(options: StartHostOptions = {}): Promise<HostHandle> {
  const token = options.token ?? randomBytes(32).toString("base64url");
  const version = options.version ?? "0.1.0";
  const bus = createEventBus();
  const app = buildApp({ token, startedAt: Date.now(), version, bus });

  const server = serve({
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: options.port ?? 0,
  });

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
    async close() {
      bus.closeAll();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
