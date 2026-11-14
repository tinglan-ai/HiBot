import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import {
  API_PREFIX,
  HealthResponse,
  PROTOCOL_VERSION,
  SendMessageInput,
  makeProblem,
} from "@hibot/protocol";
import type { LlmProvider } from "@hibot/llm";
import { createEventBus, type EventBus } from "./events.js";
import { runTurn } from "./turn.js";
import type { MessagesRepo, SessionsRepo } from "./ports.js";

export interface BuildAppOptions {
  token: string;
  startedAt: number;
  version: string;
  bus: EventBus;
  sessions: SessionsRepo;
  messages: MessagesRepo;
  /** 默认 provider；测试注入 mock，生产注入 OpenAI 兼容适配器 */
  provider: LlmProvider;
  defaultModel: string;
  /** 默认系统提示。真实产品里由 Agent 人格提供 */
  systemPrompt?: string;
}

/**
 * 只构造 Hono 应用，不监听。
 * 拆出来的理由：单元测试可以直接 `app.request(...)`，不需要真的开端口。
 */
export function buildApp(options: BuildAppOptions): Hono {
  const { token, startedAt, version, bus, sessions, messages, provider, defaultModel } = options;
  const app = new Hono();

  app.use(`${API_PREFIX}/*`, async (c, next) => {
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

  app.post(`${API_PREFIX}/sessions`, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { agentId?: string; title?: string };
    const agentId = body.agentId?.trim() || "default";
    const session = sessions.create({ agentId, title: body.title ?? null });
    return c.json({ session }, 201);
  });

  app.get(`${API_PREFIX}/sessions`, (c) => {
    const agentId = c.req.query("agentId") ?? undefined;
    return c.json({ sessions: sessions.list(agentId) });
  });

  app.get(`${API_PREFIX}/sessions/:id/messages`, (c) => {
    const id = c.req.param("id");
    if (!sessions.get(id)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    }
    return c.json({ messages: messages.listBySession(id, Number(c.req.query("limit") ?? 200)) });
  });

  /**
   * 发消息。同步跑完一个回合再返回（MVP）。
   *
   * 为什么不在这里流式返回：事件统一走 /v1/events 那一条 SSE（ADR-0005），
   * 渲染器只需要折叠一条流。命令返回时消息已落库，UI 可以立即重拉兜底。
   */
  app.post(`${API_PREFIX}/sessions/:id/messages`, async (c) => {
    const sessionId = c.req.param("id");
    if (!sessions.get(sessionId)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    }

    const parsed = SendMessageInput.safeParse({
      ...(await c.req.json().catch(() => ({}))),
      sessionId,
    });
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "消息内容为空或超长。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    const { assistantMessageId } = await runTurn(
      { sessions, messages, bus },
      {
        sessionId,
        userText: parsed.data.text,
        clientMessageId: parsed.data.clientMessageId,
        provider,
        model: defaultModel,
        ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      },
    );

    return c.json({ messageId: assistantMessageId });
  });

  return app;
}

/** 生成一个进程唯一的访问令牌 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}
