import { Hono } from "hono";
import { makeProblem, type GroupSummaryResponse } from "@hibot/protocol";
import type { LlmProvider } from "@hibot/llm";
import type { createGroupSummariesRepo } from "@hibot/store";
import {
  SUMMARY_MESSAGE_LIMIT,
  SUMMARY_MIN_MESSAGES,
  SUMMARY_SYSTEM_PROMPT,
  buildTranscript,
  messageText,
  parseSummaryOutput,
  summarizeInstruction,
  type SummaryLine,
} from "../group-summary.js";
import type { AgentsRepo, MessagesRepo, SessionsRepo } from "../ports.js";

/**
 * 群聊摘要的两个接口（M3）。
 *
 * 拆成独立文件的理由和 routes/budget.ts 一样：app.ts 已经近三千行，几条支线同时
 * 往里加路由会互相冲突，而路由之间不需要共享那一大串回合级闭包。
 *
 * 生成是**独立接口**，不挂在发消息的那条链路上：摘要失败绝不能影响对话，
 * 反过来对话进行中也用不着等摘要。
 */
export interface GroupSummaryRouteDeps {
  sessions: SessionsRepo;
  messages: MessagesRepo;
  agents: AgentsRepo;
  summaries: ReturnType<typeof createGroupSummariesRepo>;
  /** 用会话主 Bot 的网关（与回复同一个判定），没配模型时返回 null */
  pickModel: (agent?: {
    providerId?: string | null;
    model?: string | null;
  }) => { provider: LlmProvider; model: string } | null;
}

/** 会话没了 / 被归档时的统一说法：和会话相关接口的字面保持一致 */
const SESSION_NOT_FOUND = "会话不存在，它可能已经被删了。";

/** 单聊没有"群摘要"这个需求：一个人的对话本来就只有一条线 */
const NOT_A_GROUP = "只有群聊需要摘要。单聊的上下文本来就是一个人说的话。";

/** 消息太少：说清楚要几句，别让用户以为是功能坏了 */
export const TOO_FEW_MESSAGES = "这个群还没聊起来，先聊几句再总结";

/** 模型名字回帖里的凭据痕迹擦掉：detail 会直接画在界面上 */
function safeDetail(message: string): string {
  return message
    .replace(/Bearer\s+[^\s"']+/giu, "Bearer ***")
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/gu, "sk-***")
    .slice(0, 200);
}

export function createGroupSummaryRoutes(deps: GroupSummaryRouteDeps): Hono {
  const routes = new Hono();

  /** 活会话；已归档的当 404（与其它会话接口同一口径） */
  function liveSession(sessionId: string) {
    const session = deps.sessions.get(sessionId);
    return session === null || session.deletedAt !== null ? null : session;
  }

  /**
   * 读 + 生成共用的响应体。
   *
   * staleCount 在这里算而不是让界面自己数：它必须和 summary 出自同一次读取，
   * 否则会出现"摘要说已最新，旁边却提示还有 3 条"这种自相矛盾。
   */
  function payload(sessionId: string): GroupSummaryResponse {
    const row = deps.summaries.get(sessionId);
    if (row === null) return { summary: null, staleCount: 0 };
    return {
      summary: {
        sessionId: row.sessionId,
        text: row.text,
        points: row.points,
        coveredSeq: row.coveredSeq,
        createdAt: row.createdAt,
        model: row.model,
        // 没有要点 = 这次是降级生成（模型没按 JSON 回）：界面据此只说一句话
        degraded: row.points.length === 0,
      },
      staleCount: deps.summaries.messagesAfter(sessionId, row.coveredSeq),
    };
  }

  /**
   * 读摘要。
   *
   * 没有摘要回 summary: null，不是 404：「还没总结过」是一个合法状态，
   * 界面据此显示「生成摘要」，不需要先去分辨"接口挂了"和"你没点过"。
   */
  routes.get("/v1/sessions/:id/summary", (c) => {
    const session = liveSession(c.req.param("id"));
    if (session === null) return c.json(makeProblem("NOT_FOUND", { detail: SESSION_NOT_FOUND }), 404);
    return c.json(payload(session.id));
  });

  /**
   * 生成/更新摘要。这是一次真实的模型调用，费用与它带来的价值都得让用户先知道
   * （界面在按钮旁写着"会调用一次模型"）。
   */
  routes.post("/v1/sessions/:id/summary", async (c) => {
    const session = liveSession(c.req.param("id"));
    if (session === null) return c.json(makeProblem("NOT_FOUND", { detail: SESSION_NOT_FOUND }), 404);

    if (deps.sessions.participants(session.id).length <= 1) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: NOT_A_GROUP }), 400);
    }

    // 最近 N 条：listBySession 自己按 seq 倒序取完再反转，这里拿到的就是时间正序
    const recent = deps.messages.listBySession(session.id, SUMMARY_MESSAGE_LIMIT);
    if (recent.length < SUMMARY_MIN_MESSAGES) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: TOO_FEW_MESSAGES }), 400);
    }

    // 作者名：群聊里"谁说了什么"全靠它，查不到（已归档的同事）给个中性兜底
    const names = new Map(deps.agents.list().map((a) => [a.id, a.name]));
    const lines: SummaryLine[] = recent.map((m) => ({
      role: m.role,
      authorName: m.authorAgentId === null ? null : (names.get(m.authorAgentId) ?? null),
      text: messageText(m.parts),
    }));
    const transcript = buildTranscript(lines);

    const primary = deps.agents.get(session.agentId);
    const resolved = deps.pickModel(primary ?? undefined);
    if (resolved === null) {
      return c.json(
        makeProblem("MODEL_NOT_CONFIGURED", {
          detail: "还没有配置模型，摘要要用一次模型调用。点右上角「设置」填网关和模型名。",
        }),
        409,
      );
    }

    let raw = "";
    try {
      for await (const event of resolved.provider.chat({
        messages: [
          { role: "system", content: SUMMARY_SYSTEM_PROMPT },
          { role: "user", content: summarizeInstruction(transcript) },
        ],
        model: resolved.model,
        // 摘要要的是稳定复述，不是 creativity
        temperature: 0,
      })) {
        if (event.type === "text_delta") raw += event.text;
        else if (event.type === "error") throw new Error(event.message);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return c.json(
        makeProblem("MODEL_GATEWAY_FAILED", {
          detail: `摘要没生成出来：${safeDetail(detail)}`,
          retryable: true,
        }),
        502,
      );
    }

    // 一个字都没回：这不是"降级"，是这次调用白花了，得让用户知道可以再点一次
    if (raw.trim() === "") {
      return c.json(
        makeProblem("MODEL_GATEWAY_FAILED", {
          detail: "模型这次什么也没说，摘要没生成出来。再点一次试试。",
          retryable: true,
        }),
        502,
      );
    }

    const parsed = parseSummaryOutput(raw);
    // 覆盖到本次读到的最新一条：界面据此判断"之后还有没有新的"
    const coveredSeq = recent.at(-1)?.seq ?? 0;
    deps.summaries.save({
      sessionId: session.id,
      model: resolved.model,
      coveredSeq,
      points: parsed.points,
      text: parsed.text,
    });
    return c.json(payload(session.id));
  });

  return routes;
}
