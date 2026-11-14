import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { API_PREFIX, HealthResponse, PROTOCOL_VERSION, makeProblem } from "@hibot/protocol";
import { createEventBus, type EventBus } from "./events.js";

export interface HostOptions {
  /** 固定端口（测试用）；默认 0 = 随机 */
  port?: number;
  /** 版本号，写进 /health */
  version?: string;
}

export interface Host {
  readonly origin: string;
  readonly token: string;
  readonly bus: EventBus;
  readonly app: Hono;
  close(): Promise<void>;
}

export interface BuildAppOptions {
  token: string;
  startedAt: number;
  version: string;
  bus: EventBus;
}

/**
 * 只构造 Hono 应用，不监听。
 * 拆出来的理由：单元测试可以直接 `app.request(...)`，不需要真的开端口。
 */
export function buildApp(options: BuildAppOptions): Hono {
  const { token, startedAt, version, bus } = options;
  const app = new Hono();

  app.use(`${API_PREFIX}/*`, async (c, next) => {
    // /health 不需要鉴权：它是给"宿主是否活着"用的探针
    if (c.req.path === `${API_PREFIX}/health`) return next();
    if (c.req.header("authorization") !== `Bearer ${token}`) {
      return c.json(makeProblem("UNAUTHORIZED", { detail: "缺少或错误的访问令牌。" }), 401);
    }
    return next();
  });

  app.get(`${API_PREFIX}/health`, (c) =>
    c.json(
      HealthResponse.parse({
        status: "ok",
        version,
        dbVersion: 0,
        uptimeMs: Date.now() - startedAt,
        protocolVersion: PROTOCOL_VERSION,
      }),
    ),
  );

  app.get(`${API_PREFIX}/events`, (c) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        const unsubscribe = bus.subscribe({
          write(chunk) {
            controller.enqueue(enc.encode(chunk));
          },
          close() {
            controller.close();
          },
        });
        c.req.raw.signal.addEventListener("abort", () => {
          unsubscribe();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  });

  return app;
}
