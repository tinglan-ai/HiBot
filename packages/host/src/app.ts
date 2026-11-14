import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import {
  API_PREFIX,
  CreateAgentInput,
  DecideApprovalInput,
  HealthResponse,
  PROTOCOL_VERSION,
  SaveModelSettingsInput,
  SendMessageInput,
  UpdateAgentInput,
  makeProblem,
} from "@hibot/protocol";
import type { LlmProvider } from "@hibot/llm";
import type { JobService, PermissionTier } from "@hibot/tools";
import type { EventBus } from "./events.js";
import type { ModelRuntime } from "./model-runtime.js";
import type { Logger } from "./logger.js";
import { runTurn } from "./turn.js";
import type { AgentsRepo, ApprovalsRepo, AuditRepo, GrantsRepo, MessagesRepo, SessionsRepo } from "./ports.js";

export interface BuildAppOptions {
  token: string;
  startedAt: number;
  version: string;
  bus: EventBus;
  sessions: SessionsRepo;
  messages: MessagesRepo;
  approvals: ApprovalsRepo;
  grants: GrantsRepo;
  /** 每次工具调用都写一行，只追加不修改（《10-架构/04》§7 红线 3） */
  audit: AuditRepo;
  /** 显式注入的 provider（测试 / E2E / 强制 mock）。给了就永远用它，不再看用户配置 */
  provider?: LlmProvider;
  defaultModel: string;
  /** 用户自己配的模型（baseURL + 模型名 + 密钥）。没注入 provider 时走这里 */
  model: ModelRuntime;
  /** 已脱敏、已轮转的宿主日志 */
  logger: Logger;
  /** 后台命令服务。run_command 超过 5 秒会把命令交给它 */
  jobs: JobService;
  agents: AgentsRepo;
  /** 默认系统提示。真实产品里由 Agent 人格提供 */
  systemPrompt?: string;
  /** 工具能碰的文件边界与权限档位 */
  workspaceRoot: string;
  tier: PermissionTier;
}

/** 审批等不到决定时的兜底（与 turn.ts 的 TTL 一致） */
const APPROVAL_WAIT_MS = 60 * 60 * 1000;

/** 重名靠数据库唯一索引兜住——先查一遍再插会在并发下漏掉（"两个都查了都没有"） */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/.test(error.message);
}

/**
 * 只构造 Hono 应用，不监听。
 * 拆出来的理由：单元测试可以直接 `app.request(...)`，不需要真的开端口。
 */
export function buildApp(options: BuildAppOptions): Hono {
  const {
    token,
    startedAt,
    version,
    bus,
    sessions,
    messages,
    approvals,
    grants,
    audit,
    defaultModel,
    model,
    logger,
    jobs,
    agents,
  } = options;

  /**
   * 人格为空时的保底设定。
   *
   * 有它和没它差很多：没有系统提示时模型会滑向"通用助手"的口吻，
   * 而这个产品的全部调性是"一个同事"，不是"一个更聪明的搜索框"。
   */
  const DEFAULT_PERSONA =
    "你是一个跑在用户自己电脑上的 AI 同事。说话直接、具体，少说客套话；不确定的事先说清楚不确定在哪。";

  /**
   * 系统提示 = Bot 人格 + 全局规则。
   * 人格在前：模型对开头的身份设定更敏感；规则在后，作为底线覆盖人格里的小任性。
   */
  function composeSystemPrompt(agent: { name: string; persona: string } | null, base?: string): string {
    const persona = agent?.persona.trim() ?? "";
    const identity = persona === "" ? DEFAULT_PERSONA : `你叫「${agent?.name ?? "HiBot"}」。${persona}`;
    return base ? `${identity}\n\n${base}` : identity;
  }

  /**
   * 这一次请求该用哪个 provider。
   * 注入的 provider 优先（测试与 E2E 靠它可复现），否则读用户设置；
   * 两者都没有就是**没配模型**——这时不能拿 mock 假装能聊，要明确告诉用户去设置。
   */
  function pickModel(): { provider: LlmProvider; model: string } | null {
    if (options.provider) return { provider: options.provider, model: defaultModel };
    return model.resolve();
  }
  const app = new Hono();

  /** 正在等用户决定的审批：id → resolve 函数。决定后由 decide 路由唤醒。 */
  const waiters = new Map<string, (v: "once" | "always" | "deny") => void>();

  /** 正在跑的回合：会话 id → 取消器。用户点"停止"时中断，信号会一路传到命令执行。 */
  const running = new Map<string, AbortController>();

  function awaitApproval(approvalId: string, signal: AbortSignal): Promise<"once" | "always" | "deny"> {
    return new Promise((resolve) => {
      const settle = (v: "once" | "always" | "deny"): void => {
        if (!waiters.has(approvalId)) return;
        waiters.delete(approvalId);
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        approvals.expireStale();
        settle("deny");
      }, APPROVAL_WAIT_MS);
      waiters.set(approvalId, settle);
      if (signal.aborted) settle("deny");
      else signal.addEventListener("abort", () => settle("deny"), { once: true });
    });
  }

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

  // ── Bot ────────────────────────────────────────────────────
  // 列表要带上"最近一个会话"，否则界面没法做到"点一下就进去"

  function summarizeAgents(): Array<ReturnType<AgentsRepo["create"]> & { sessionId: string | null; lastActiveAt: number | null }> {
    const recent = new Map<string, { id: string; updatedAt: number }>();
    // sessions.list() 已按 updated_at DESC 排好，第一个就是每个 Bot 最近的会话
    for (const session of sessions.list()) {
      if (!recent.has(session.agentId)) recent.set(session.agentId, session);
    }
    return agents.list().map((agent) => {
      const last = recent.get(agent.id);
      return { ...agent, sessionId: last?.id ?? null, lastActiveAt: last?.updatedAt ?? null };
    });
  }

  app.get(`${API_PREFIX}/agents`, (c) => c.json({ agents: summarizeAgents() }));

  app.post(`${API_PREFIX}/agents`, async (c) => {
    const parsed = CreateAgentInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "名字要 1-40 个字，人格最多 4000 字。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    try {
      const agent = agents.create({
        name: parsed.data.name.trim(),
        ...(parsed.data.emoji !== undefined ? { emoji: parsed.data.emoji } : {}),
        ...(parsed.data.persona !== undefined ? { persona: parsed.data.persona } : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
        ...(parsed.data.tier !== undefined ? { tier: parsed.data.tier } : {}),
      });
      return c.json({ agent: { ...agent, sessionId: null, lastActiveAt: null } }, 201);
    } catch (error) {
      if (isUniqueViolation(error)) {
        return c.json(
          makeProblem("CONFLICT", { detail: `已经有一个叫「${parsed.data.name.trim()}」的 Bot 了，换个名字。` }),
          409,
        );
      }
      throw error;
    }
  });

  app.patch(`${API_PREFIX}/agents/:id`, async (c) => {
    const id = c.req.param("id");
    const parsed = UpdateAgentInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "名字要 1-40 个字，人格最多 4000 字。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    try {
      const updated = agents.update(id, parsed.data);
      if (!updated) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
      const summary = summarizeAgents().find((a) => a.id === id);
      return c.json({ agent: summary ?? { ...updated, sessionId: null, lastActiveAt: null } });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return c.json(makeProblem("CONFLICT", { detail: "这个名字已经被别的 Bot 用了。" }), 409);
      }
      throw error;
    }
  });

  app.post(`${API_PREFIX}/sessions`, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { agentId?: string; title?: string };
    const agentId = body.agentId?.trim() || "default";
    if (!agents.get(agentId)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot，它可能已经被删除了。" }), 404);
    }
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

    const chosen = pickModel();
    if (!chosen) {
      return c.json(
        makeProblem("MODEL_NOT_CONFIGURED", {
          detail: "还没有配置模型。点右上角「设置」，填上网关地址、模型名和 API Key。",
        }),
        409,
      );
    }

    const startedTurnAt = Date.now();
    logger.info("回合开始", { sessionId, model: chosen.model, historyLimit: undefined });

    const session = sessions.get(sessionId);
    if (!session) return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    const agent = agents.get(session.agentId);
    const systemPrompt = composeSystemPrompt(agent, options.systemPrompt);
    // Bot 自己的模型优先：同一个网关下，"便宜的 Bot"和"聪明的 Bot"可以并存
    const modelName = agent?.model ?? chosen.model;

    const controller = new AbortController();
    running.set(sessionId, controller);
    try {
      const { assistantMessageId } = await runTurn(
        {
          sessions,
          messages,
          approvals,
          grants,
          audit,
          logger,
          jobs,
          bus,
          workspaceRoot: options.workspaceRoot,
          tier: options.tier,
          awaitApproval,
        },
        {
          sessionId,
          userText: parsed.data.text,
          clientMessageId: parsed.data.clientMessageId,
          provider: chosen.provider,
          model: modelName,
          signal: controller.signal,
          systemPrompt,
        },
      );

      logger.info("回合结束", { sessionId, durationMs: Date.now() - startedTurnAt, messageId: assistantMessageId });
      return c.json({ messageId: assistantMessageId });
    } finally {
      running.delete(sessionId);
    }
  });

  // ── 模型设置 ────────────────────────────────────────────────
  // 三个接口都不返回明文密钥：界面只能看到"配没配"和尾号（《05》§3）。

  app.get(`${API_PREFIX}/settings/model`, (c) => c.json(model.settings()));

  app.put(`${API_PREFIX}/settings/model`, async (c) => {
    const parsed = SaveModelSettingsInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "地址要以 http:// 或 https:// 开头，模型名不能为空。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }
    const saved = model.save(parsed.data);
    // 记地址和模型名便于排障；密钥只可能以尾号形式出现，且这里根本不传它
    logger.info("模型配置已更新", { baseURL: saved.baseURL, model: saved.model, keyTail: saved.keyTail });
    return c.json(saved);
  });

  /**
   * 测试连接：由宿主发请求，渲染器只拿结论——密钥一步都不出这个进程。
   */
  app.post(`${API_PREFIX}/settings/model/test`, async (c) => {
    return c.json(await model.testConnection());
  });

  /**
   * 中断当前回合。幂等：没有回合在跑时返回 aborted=false。
   * 中断不等于回滚——已经写进库的消息片段留着，用户看到的部分就是真实发生的部分。
   */
  app.post(`${API_PREFIX}/sessions/:id/interrupt`, (c) => {
    const controller = running.get(c.req.param("id"));
    controller?.abort();
    return c.json({ aborted: controller !== undefined });
  });

  /**
   * 待决审批。带 sessionId 就只看那个会话（会话底部的卡），
   * 不带就是全局（顶栏的「需要你」）。
   */
  app.get(`${API_PREFIX}/approvals`, (c) => {
    approvals.expireStale();
    const sessionId = c.req.query("sessionId");
    return c.json({ approvals: sessionId ? approvals.listPending(sessionId) : approvals.listPendingAll() });
  });

  /**
   * 已记住的授权。
   *
   * 用户批准过的每一条都要能看见——否则"我到底给了它多少权限"这个问题没有答案。
   */
  app.get(`${API_PREFIX}/grants`, (c) => {
    grants.purgeExpired();
    const previews = approvals.latestByFingerprint();
    return c.json({
      grants: grants.list().map((grant) => {
        const preview = previews.get(grant.fingerprint);
        return {
          ...grant,
          description: preview?.description ?? "（当时没有留下描述）",
          argsPreview: preview?.argsPreview ?? "",
        };
      }),
    });
  });

  app.delete(`${API_PREFIX}/grants/:fingerprint`, (c) => {
    const fingerprint = c.req.param("fingerprint");
    const revoked = grants.remove(fingerprint);
    // 审计日志里记指纹前 12 位就够定位，完整指纹没有额外价值
    if (revoked) logger.info("授权已撤销", { fingerprint: fingerprint.slice(0, 12) });
    return c.json({ revoked });
  });

  /**
   * 审批决定。这是唯一能放行工具的入口，所以幂等与状态校验都在这里做。
   */
  app.post(`${API_PREFIX}/approvals/:id/decide`, async (c) => {
    const id = c.req.param("id");
    const parsed = DecideApprovalInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "决定只能是 once / always / deny。" }), 400);
    }

    const approval = approvals.get(id);
    if (!approval) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这条审批。" }), 404);
    if (approval.status !== "pending") {
      return c.json(makeProblem("APPROVAL_ALREADY_DECIDED", { detail: "这条审批已经处理过了。" }), 409);
    }
    if (Date.now() > approval.expiresAt) {
      approvals.expireStale();
      return c.json(makeProblem("APPROVAL_EXPIRED", { detail: "这条审批已超时，请重新发起操作。" }), 409);
    }

    const waiter = waiters.get(id);
    if (!waiter) {
      // 应用重启后审批记录还在，但等待它的回合没了。标记过期而不是假装答应。
      approvals.expireStale();
      return c.json(
        makeProblem("APPROVAL_EXPIRED", { detail: "这条审批对应的操作已经不在运行了。" }),
        409,
      );
    }

    waiter(parsed.data.decision);
    return c.json({ approvalId: id, decision: parsed.data.decision });
  });

  return app;
}

/** 生成一个进程唯一的访问令牌 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}
