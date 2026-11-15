import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import {
  API_PREFIX,
  AddParticipantInput,
  ApprovalSummary,
  AvatarUploadInput,
  AvatarUploadResult,
  CreateAgentInput,
  CreateSessionInput,
  DecideApprovalInput,
  HealthResponse,
  PROTOCOL_VERSION,
  RenameSessionInput,
  RewritePersonaInput,
  RewritePersonaResult,
  RollbackPersonaInput,
  SaveModelSettingsInput,
  SaveProviderInput,
  SearchResponse,
  SendMessageInput,
  UpdateAgentInput,
  makeProblem,
} from "@hibot/protocol";
import type { LlmProvider } from "@hibot/llm";
import type { AgentRow, ApprovalRow, JournalRow, MessageRow, PartRow, SessionRow } from "@hibot/store";
import { tierRank, type JobService, type PermissionTier } from "@hibot/tools";
import { AvatarValidationError, type AvatarStore } from "./avatars.js";
import type { EventBus } from "./events.js";
import type { ModelRuntime } from "./model-runtime.js";
import type { Logger } from "./logger.js";
import {
  DuplicateMessageError,
  appendUserMessage,
  readDecision,
  resumeTurn,
  runAssistantTurn,
  type ApprovalDecision,
  type RunTurnDeps,
} from "./turn.js";
import { parseMentions } from "./mentions.js";
import { appendSystemMessage } from "./notices.js";
import { rewritePersona } from "./persona-rewrite.js";
import type {
  AgentsRepo,
  ApprovalsRepo,
  AuditRepo,
  GrantsRepo,
  JournalRepo,
  MessagesRepo,
  PersonaRepo,
  SessionsRepo,
} from "./ports.js";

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
  /** 回合断点：重启后靠它把挂起的回合接着跑完（HIB-064） */
  journal: JournalRepo;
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
  /** 人格历史。每次保存人格留一版，最近 20 版可回滚 */
  personaVersions: PersonaRepo;
  /** 默认系统提示。真实产品里由 Agent 人格提供 */
  systemPrompt?: string;
  /** 工具能碰的文件边界与权限档位 */
  workspaceRoot: string;
  /** 全局默认档位。Bot 自己的档位只能更严，不能更松 */
  tier: PermissionTier;
  /** 数据库 schema 版本，健康检查如实上报（以前恒为 0，等于没有这个人） */
  dbVersion?: number;
  /** 头像 blob。测试可以不注入；不注入时头像接口整体不挂载 */
  avatars?: AvatarStore;
}

/** 审批等不到决定时的兜底（与 turn.ts 的 TTL 一致） */
const APPROVAL_WAIT_MS = 60 * 60 * 1000;

/** 自动标题最多取这么多字：够认出话题，又不至于把半条消息塞进列表 */
const AUTO_TITLE_MAX_CHARS = 30;

/** 乐观并发校验失败时的统一说法：用户能照着做的是"刷新"，不是理解 409 */
const STALE_AGENT_DETAIL = "这个 Bot 刚在别处改过，刷新一下再改";

/** 任务被清理后的统一说法（列表只留最近 20 个结束的 job） */
const JOB_NOT_FOUND_DETAIL = "找不到这个后台任务，它可能已经结束并被清理了。";

/**
 * 用第一条消息当会话标题。
 *
 * 空白先归一化再截：列表只显示一行，留着换行等于把后半截塞进看不见的地方；
 * 反过来先截再归一，截断点上的换行会留成尾巴空格。
 * 按码点切而不是 slice(0, 30)：emoji 占两个 UTF-16 单元，硬切会切出半个代理对。
 */
function autoTitleFrom(text: string): string {
  const flat = text.trim().replace(/\s+/g, " ");
  return Array.from(flat).slice(0, AUTO_TITLE_MAX_CHARS).join("").trimEnd();
}

/** 重名靠数据库唯一索引兜住——先查一遍再插会在并发下漏掉（"两个都查了都没有"） */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/.test(error.message);
}

/**
 * 模型错误会原样进 HTTP 响应，先擦掉可能回显的凭据再截断。
 *
 * provider 的报错里可能带请求头或 URL（有的网关会把带 key 的地址写进错误页），
 * detail 是给界面展示的，不能顺手把密钥送到渲染器里。
 */
function safeModelErrorDetail(message: string): string {
  return message
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer ***")
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-***")
    .slice(0, 200);
}

/** 导出件里说话人的标签。用户一侧固定是「你」，助手一侧用 Bot 当前的名字 */
const EXPORT_USER_LABEL = "你";

/** 会话没起过名时导出标题 */
const UNTITLED_EXPORT = "未命名对话";

/** 会话挂着的 Bot 查不到时的兜底名字（Bot 已被归档，或是历史数据） */
const FALLBACK_BOT_NAME = "HiBot";

/**
 * 一次导出最多带走多少条消息。
 *
 * 导出是"把整个对话带走"，不能沿用列表接口那 200 条默认值；
 * 上限只防几十万条一口气进内存把窗口卡死，正常长对话远远到不了。
 */
const EXPORT_MAX_MESSAGES = 10_000;

/** 搜索词上限。再长就不是搜索，是往 LIKE 里塞一整段文章 */
const SEARCH_QUERY_MAX_CHARS = 200;

/** 群聊人数上限，与 CreateSessionInput.participantIds 的 max(12) 对齐 */
const GROUP_PARTICIPANTS_MAX = 12;
const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 50;

/** 两位补零：Date 的月份从 0 开始，全靠手拼时间串 */
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地时间写成 ISO 形状：导出件是给人看的，UTC 的 Z 会让人对不上自己几点聊的 */
function localIso(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * 工具卡转成引用行。
 *
 * 片段里存的是 JSON；解析失败返回 null 跳过这一行——导出是"把已发生的事带走"，
 * 一条写坏的片段不该让整份文件 500。这种坏数据是真实存在的：旧版本写的格式、
 * 写到一半被强杀的片段。参数预览压成一行：引用块里换行会把它拆散。
 */
function renderToolCall(content: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    // 已知且可控：坏的只是这一条展示数据，跳过它不影响其余部分
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  if (!("toolName" in raw) || typeof raw.toolName !== "string") return null;
  if (!("status" in raw) || typeof raw.status !== "string") return null;
  const preview = "argsPreview" in raw && typeof raw.argsPreview === "string" ? raw.argsPreview : "";
  const args = preview.replace(/\s+/gu, " ").trim();
  const head = `> 工具调用：${raw.toolName} — ${raw.status}`;
  return args === "" ? head : `${head}\n> ${args}`;
}

/**
 * 一条消息渲染成 Markdown 块。
 *
 * reasoning 不导出：那是模型的草稿，用户要带走的是"它说了什么、干了什么"。
 * system 导出成引用块：成员进出这类提示是会话事实的一部分，丢了记录就对不上。
 * 文本与工具卡按片段顺序穿插；返回 null 表示这条消息没有可导出的内容。
 */
function renderMessage(
  message: MessageRow & { parts: PartRow[] },
  fallbackBotName: string,
  names: ReadonlyMap<string, string>,
): string | null {
  if (message.role === "system") {
    const text = message.parts
      .filter((p) => p.kind === "text")
      .map((p) => p.content)
      .join("")
      .trim();
    // 逐行加引用符：只给第一行加的话，多行提示在 Markdown 里会被当成普通段落
    return text === "" ? null : text.split("\n").map((line) => `> ${line}`).join("\n");
  }
  if (message.role !== "user" && message.role !== "assistant") return null;
  // 群聊里每条回复署自己的作者；旧数据没有作者，退回会话的主 Bot
  const label =
    message.role === "user"
      ? EXPORT_USER_LABEL
      : message.authorAgentId !== null
        ? (names.get(message.authorAgentId) ?? fallbackBotName)
        : fallbackBotName;
  const blocks: string[] = [];
  let text = "";
  const flushText = (): void => {
    const trimmed = text.trim();
    if (trimmed !== "") blocks.push(`**${label}**：${trimmed}`);
    text = "";
  };
  // 仓储已按 ordinal 排好，这里不再排一遍
  for (const part of message.parts) {
    if (part.kind === "text") {
      text += part.content;
      continue;
    }
    if (part.kind !== "tool_call") continue;
    flushText();
    const line = renderToolCall(part.content);
    if (line !== null) blocks.push(line);
  }
  flushText();
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

/** 导出全文：标题 + Bot 与导出时间 + 按顺序的各方消息 */
function renderExport(input: {
  title: string | null;
  /** 顶栏那行"和谁聊的"：单聊是 Bot 名，群聊是参与者名单 */
  botLabel: string;
  /** Bot id → 名字：群聊里每条回复署自己的作者 */
  names: ReadonlyMap<string, string>;
  /** 查不到作者时的兜底名字（会话的主 Bot，或升级前的历史数据） */
  fallbackBotName: string;
  exportedAt: number;
  messages: Array<MessageRow & { parts: PartRow[] }>;
}): string {
  const rawTitle = input.title?.trim() ?? "";
  const title = rawTitle === "" ? UNTITLED_EXPORT : rawTitle;
  const header = `# ${title}\n\n> Bot：${input.botLabel} · 导出时间：${localIso(input.exportedAt)}\n\n---`;
  const blocks = input.messages
    .map((m) => renderMessage(m, input.fallbackBotName, input.names))
    .filter((b): b is string => b !== null);
  return `${[header, ...blocks].join("\n\n")}\n`;
}

/**
 * 审批转 DTO 一律走这里。
 *
 * 库里存着 argsRaw（完整参数，重放校验要用）和指纹；界面只需要预览。
 * 之前直接把行对象塞进响应，等于把一个可能夹带密钥的完整命令交给渲染进程——
 * 一次 XSS 就能把它带走。ApprovalSummary 是白名单，zod 会剔除多余字段。
 */
function toApprovalDto(
  row: ApprovalRow,
  agentName: string | null,
  resumeError?: string | null,
): ApprovalSummary {
  return ApprovalSummary.parse({
    ...row,
    agentName,
    ...(resumeError !== undefined ? { resumeError } : {}),
  });
}

/** 群聊里一个人都回不了时的统一说法：不是错误，但用户必须知道下一步做什么 */
function noRespondersProblem(): ReturnType<typeof makeProblem> {
  return makeProblem("CONFLICT", {
    detail: "这个会话里的 Bot 都被归档了。先恢复它们，或者新建一个对话。",
  });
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
    journal,
    defaultModel,
    model,
    logger,
    jobs,
    agents,
    personaVersions,
    avatars,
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
  function pickModel(agent?: {
    providerId?: string | null;
    model?: string | null;
  }): { provider: LlmProvider; model: string } | null {
    // 注入的 provider 是测试/E2E 的替身，不分网关；模型名仍然尊重 Bot 的选择
    if (options.provider) return { provider: options.provider, model: agent?.model ?? defaultModel };
    return model.resolve(agent);
  }
  const app = new Hono();

  /**
   * 正在等用户决定的审批：id → 唤醒函数。
   *
   * 只负责"叫醒回合"，不传递决定值：并发的两次 decide 只有一次能过 CAS，
   * 被挡下的那次如果把自己的决定值递过去，回合就会执行一个用户没做过的决定。
   * 决定值一律由回合自己从库里读（turn.ts 的 readDecision）。
   */
  const waiters = new Map<string, () => void>();

  /** 正在跑的回合：会话 id → 取消器。用户点"停止"时中断，信号会一路传到命令执行。 */
  const running = new Map<string, AbortController>();

  /** 正在续跑的断点：审批 id → 那一趟的 Promise。同一个审批只允许一趟在跑。 */
  const resuming = new Map<string, Promise<void>>();

  /**
   * 启动时恢复不了的"已批准但未执行"断点：审批 id → 给用户看的原因。
   *
   * 这些审批已经是终态，点不了第二次，但操作确实没执行。GET /v1/approvals 会把它们
   * 连同 resumeError 一起返回，不能假装处理完了。
   */
  const stuckResumes = new Map<string, string>();

  function awaitApproval(approvalId: string, signal: AbortSignal): Promise<"decided" | "aborted"> {
    return new Promise((resolve) => {
      const settle = (v: "decided" | "aborted"): void => {
        if (!waiters.has(approvalId)) return;
        waiters.delete(approvalId);
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        approvals.expireStale();
        settle("decided");
      }, APPROVAL_WAIT_MS);
      waiters.set(approvalId, () => settle("decided"));
      // 中断不是"用户拒绝"：交给上层把审批记成超时，而不是伪造一次否决
      if (signal.aborted) settle("aborted");
      else signal.addEventListener("abort", () => settle("aborted"), { once: true });
    });
  }

  /**
   * 一个回合要用的依赖。首跑与续跑都从这里拿，免得两处各拼一份、慢慢漂开。
   * tier 是"这一次实际生效的档位"（Bot 档位只能更严，见《10-架构/04》§3.1）。
   */
  function turnDeps(tier: PermissionTier): RunTurnDeps {
    return {
      sessions,
      messages,
      approvals,
      grants,
      audit,
      journal,
      logger,
      jobs,
      bus,
      workspaceRoot: options.workspaceRoot,
      tier,
      awaitApproval,
    };
  }

  /** 这个会话里还能回话的参与者：已归档/已删掉的 Bot 不在列表里，没法执行工具 */
  function liveResponders(sessionId: string): AgentRow[] {
    return sessions
      .participants(sessionId)
      .map((id) => agents.get(id))
      .filter((a): a is AgentRow => a !== null);
  }

  /**
   * 每个人用哪个网关：Bot 自己的优先，没选就默认网关（多网关在 model-runtime 里）。
   *
   * 发消息与内联重试共用：两处各写一遍的话，某天只改了一边，
   * "重试走的网关和首发不一样"这种问题很难在界面上看出来。
   */
  function resolveReplyPlans(
    responders: AgentRow[],
    totalResponders: number,
  ):
    | { plans: Array<{ agent: AgentRow; provider: LlmProvider; model: string }> }
    | { detail: string } {
    const resolved = responders.map((agent) => ({ agent, model: pickModel(agent) }));
    const unconfigured = resolved.filter((p) => p.model === null).map((p) => p.agent.name);
    if (unconfigured.length > 0) {
      return {
        detail:
          unconfigured.length === totalResponders
            ? "还没有配置模型。点右上角「设置」，填上网关地址、模型名和 API Key。"
            : `这些同事的网关还没配好：${unconfigured.join("、")}。到「设置」里给它们选一个网关，或换个默认网关。`,
      };
    }
    return {
      plans: resolved.flatMap((p) =>
        p.model === null ? [] : [{ agent: p.agent, provider: p.model.provider, model: p.model.model }],
      ),
    };
  }

  /**
   * 依次跑这一轮的回复。
   *
   * 发消息与内联重试必须走同一份：群聊参与者提示、打字指示、"停止"拦截,
   * 以及"成功/报错/中断都要灭灯"这些行为不能两处各写一份、慢慢漂开。
   */
  async function runReplies(input: {
    sessionId: string;
    userText: string;
    responders: AgentRow[];
    plans: ReadonlyArray<{ agent: AgentRow; provider: LlmProvider; model: string }>;
    signal: AbortSignal;
    /** 重新生成：上下文只截到被重试的那条用户消息，别把失败留下的半截回复喂回去 */
    historyUpToSeq?: number;
  }): Promise<string[]> {
    const { sessionId, userText, responders, plans, signal } = input;
    const participantsForHistory = responders.map((a) => ({ id: a.id, name: a.name }));
    // 被点名时告诉模型"这轮只点了谁"：它看得见群里其他人，才可能说"让 X 来答"
    const mentionNote =
      plans.length < responders.length
        ? `这一轮用户点名了：${plans.map((p) => p.agent.name).join("、")}，只有被点名的人回话。`
        : "";
    const groupNote =
      responders.length > 1
        ? `\n\n【群聊】这是一个群聊，参与者：${participantsForHistory.map((p) => p.name).join("、")}。你只代表自己说话，不要替别人回答，也不要替别人做决定；其他同事的发言在历史里以「名字：」开头。${mentionNote}`
        : "";

    const assistantMessageIds: string[] = [];
    for (const plan of plans) {
      const { agent, provider, model: modelName } = plan;
      // 用户点了停止：已经在跑的那一轮会正常收尾，后面的不再开口
      if (signal.aborted) break;

      /**
       * 实际生效的档位：Bot 的档位只能收紧，不能放大（《10-架构/04》§3.1）。
       *
       * 取更严的那个而不是直接信 agent.tier：全局档位是宿主启动时的安全边界，
       * 一个 Bot 的配置不该能把它撬开。反过来，Bot 设成只读就必须真的是只读——
       * 以前这个字段存了、能改，但一次都没被读过。
       */
      const effectiveTier: PermissionTier =
        tierRank(agent.tier) < tierRank(options.tier) ? agent.tier : options.tier;

      // 先亮"正在输入"再落 assistant 消息：顺序反过来的话，界面上会先冒出一个空气泡
      bus.emit({ type: "agent.typing", sessionId, agentId: agent.id, active: true });
      try {
        const { assistantMessageId } = await runAssistantTurn(turnDeps(effectiveTier), {
          sessionId,
          authorAgentId: agent.id,
          authorName: agent.name,
          ...(responders.length > 1 ? { groupParticipants: participantsForHistory } : {}),
          userText,
          provider,
          // Bot 自己的模型优先：同一个网关下，"便宜的 Bot"和"聪明的 Bot"可以并存
          model: modelName,
          systemPrompt: `${composeSystemPrompt(agent, options.systemPrompt)}${groupNote}`,
          ...(input.historyUpToSeq !== undefined ? { historyUpToSeq: input.historyUpToSeq } : {}),
          signal,
        });
        assistantMessageIds.push(assistantMessageId);
      } finally {
        // 成功、报错、用户停止都要灭灯：漏掉这条，那只 Bot 会永远显示在打字
        bus.emit({ type: "agent.typing", sessionId, agentId: agent.id, active: false });
      }
    }
    return assistantMessageIds;
  }

  /**
   * 断点续跑要的模型与档位。返回 null 表示这个断点已经跑不起来了
   * （会话被删、Bot 被归档、或网关没配），调用方必须明确告诉用户，而不是假装成功。
   */
  function planResume(row: JournalRow): { provider: LlmProvider; model: string; tier: PermissionTier } | null {
    // 会话删了就不再续跑：断点里的工具调用属于一场用户已经放弃的对话
    if (findLiveSession(row.sessionId) === null) return null;
    const agent = row.agentId === null ? null : agents.get(row.agentId);
    if (row.agentId !== null && agent === null) return null;
    const resolved = pickModel(agent ?? undefined);
    if (resolved === null) return null;
    const tier: PermissionTier =
      agent === null || tierRank(agent.tier) >= tierRank(options.tier) ? options.tier : agent.tier;
    return { provider: resolved.provider, model: resolved.model, tier };
  }

  app.use(`${API_PREFIX}/*`, async (c, next) => {
    if (c.req.path === `${API_PREFIX}/health`) return next();
    /**
     * 头像读取是唯一豁免鉴权的 GET：<img src> 带不了 Authorization 头。
     *
     * 敢免鉴权的前提是 id 为 128px PNG 的 sha256（256 位，猜不出来），
     * 接口只读、只返回图片，宿主又只监听 127.0.0.1；上传接口仍然要令牌。
     * 这里显式放行而不是把整条 /v1/* 放开，避免以后新增 GET 时被顺手带出去。
     */
    if (c.req.method === "GET" && c.req.path.startsWith(`${API_PREFIX}/avatars/`)) return next();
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
        dbVersion: options.dbVersion ?? 0,
        uptimeMs: Date.now() - startedAt,
        protocolVersion: PROTOCOL_VERSION,
      }),
    ),
  );

  // ── 头像 ───────────────────────────────────────────────────
  if (avatars) {
    app.post(`${API_PREFIX}/avatars`, async (c) => {
      const parsed = AvatarUploadInput.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) {
        return c.json(
          makeProblem("VALIDATION_FAILED", {
            detail: "头像必须是 32/64/128 三张 PNG dataURL。",
            context: { issues: parsed.error.issues },
          }),
          400,
        );
      }
      try {
        const result = avatars.put(parsed.data);
        return c.json(AvatarUploadResult.parse(result), 201);
      } catch (error) {
        if (error instanceof AvatarValidationError) {
          return c.json(makeProblem("VALIDATION_FAILED", { detail: error.message }), 400);
        }
        throw error;
      }
    });

    /**
     * 取头像。Content-Type 固定 image/png，缓存一年且 immutable：
     * 内容寻址意味着同一个 id 永远不会变，浏览器可以放心缓存。
     */
    app.get(`${API_PREFIX}/avatars/:id`, (c) => {
      const size = Number(c.req.query("size") ?? "64");
      const found = avatars.get(c.req.param("id"), size);
      if (!found) {
        return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个头像。" }), 404);
      }
      return new Response(found.bytes, {
        status: 200,
        headers: {
          "content-type": found.contentType,
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    });
  }

  app.get(`${API_PREFIX}/events`, (c) => {
    /**
     * 断线续传：客户端带上最后收到的 seq（EventSource 用标准头，其余用 ?since=）。
     * 没带就只收新事件，行为与以前完全一致。
     */
    const rawSince = c.req.header("last-event-id") ?? c.req.query("since");
    const since = rawSince === undefined ? Number.NaN : Number(rawSince);
    const replayFrom = Number.isFinite(since) && since >= 0 ? { since } : undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        const unsubscribe = bus.subscribe(
          {
            write(chunk) {
              controller.enqueue(enc.encode(chunk));
            },
            close() {
              controller.close();
            },
          },
          replayFrom,
        );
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

  /**
   * 给 Bot 挂上"最近一个会话"和"最后活跃"。
   *
   * 泛型不是花架子：归档列表的元素多一个 archivedAt，用同一个函数就不会出现
   * "列表里有、归档里丢字段"这种两边各自维护的漂移。
   */
  function summarizeAgents<T extends { id: string }>(
    source: readonly T[],
  ): Array<T & { sessionId: string | null; lastActiveAt: number | null }> {
    const recent = new Map<string, { id: string; updatedAt: number }>();
    // sessions.list() 已按 updated_at DESC 排好，第一个就是每个 Bot 最近的会话。
    // 群聊里"最近聊过"要算到每个参与者头上：B 在群里刚说过话，
    // 回到左栏却显示"没聊过"，用户会以为那句没发出去。
    // N+1 在这里可以接受：本地应用，会话数量级是几十，SQLite 是内存查询。
    for (const session of sessions.list()) {
      const participants = sessions.participants(session.id);
      for (const id of participants.length > 0 ? participants : [session.agentId]) {
        if (!recent.has(id)) recent.set(id, session);
      }
    }
    return source.map((agent) => {
      const last = recent.get(agent.id);
      return { ...agent, sessionId: last?.id ?? null, lastActiveAt: last?.updatedAt ?? null };
    });
  }

  app.get(`${API_PREFIX}/agents`, (c) => c.json({ agents: summarizeAgents(agents.list()) }));

  /**
   * 已归档的 Bot。
   *
   * 归档不是删除：会话与消息都还在，恢复之后能接着聊。用户建错一个 Bot 的成本
   * 不该是"它永远占着左栏"。
   */
  app.get(`${API_PREFIX}/agents/archived`, (c) =>
    c.json({ agents: summarizeAgents(agents.listArchived()) }),
  );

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
        ...(parsed.data.avatar !== undefined ? { avatar: parsed.data.avatar } : {}),
        ...(parsed.data.persona !== undefined ? { persona: parsed.data.persona } : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
        ...(parsed.data.providerId !== undefined ? { providerId: parsed.data.providerId } : {}),
        ...(parsed.data.tier !== undefined ? { tier: parsed.data.tier } : {}),
      });
      // 第一版人格：没有它，"改过一次之后就找不回最初的设定"了。
      // 空人格不记：回滚到它等于清空，用户要清空直接删字就行，不需要一条历史。
      if (agent.persona.trim() !== "") personaVersions.append(agent.id, agent.persona);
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
      const before = agents.get(id);
      if (!before) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
      // 带 expectedUpdatedAt 才有 CAS：老客户端不传，行为与以前完全一样
      if (
        parsed.data.expectedUpdatedAt !== undefined &&
        before.updatedAt !== parsed.data.expectedUpdatedAt
      ) {
        return c.json(makeProblem("CONFLICT", { detail: STALE_AGENT_DETAIL }), 409);
      }
      const updated = agents.update(id, parsed.data);
      if (!updated) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
      // 只记"人格真的变了"的那一次：改名字不该在人格历史里占一格
      if (updated.persona !== before.persona) {
        personaVersions.append(id, updated.persona);
      }
      const summary = summarizeAgents(agents.list()).find((a) => a.id === id);
      return c.json({ agent: summary ?? { ...updated, sessionId: null, lastActiveAt: null } });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return c.json(makeProblem("CONFLICT", { detail: "这个名字已经被别的 Bot 用了。" }), 409);
      }
      throw error;
    }
  });

  /**
   * 人格历史。
   *
   * 改人格是改"这个同事是谁"：用户会想"上周它明明说话更直接"。
   * 只留最近 20 版——不是无限历史，界面上也不需要翻到三个月前。
   */
  app.get(`${API_PREFIX}/agents/:id/persona/versions`, (c) => {
    const id = c.req.param("id");
    if (!agents.get(id)) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
    return c.json({ versions: personaVersions.list(id) });
  });

  /**
   * 回滚人格到某一版。
   *
   * 回滚不新增版本：历史记的是"用户保存过的设定"，回滚只是重新选中其中一版；
   * 再记一条会让历史里出现两个一模一样的条目。
   * versionId 必须属于这个 Bot——否则就是拿 A 的人格去覆盖 B。
   */
  app.post(`${API_PREFIX}/agents/:id/persona/rollback`, async (c) => {
    const id = c.req.param("id");
    const parsed = RollbackPersonaInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "要给出要回滚到的版本号。" }), 400);
    }
    // 先读 before 再做版本校验：回滚要针对用户看到的那个版本的 Bot 做，
    // 期间别处改过就拒绝，避免用一份过期快照覆盖掉别人刚保存的人格
    const before = agents.get(id);
    if (!before) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
    if (
      parsed.data.expectedUpdatedAt !== undefined &&
      before.updatedAt !== parsed.data.expectedUpdatedAt
    ) {
      return c.json(makeProblem("CONFLICT", { detail: STALE_AGENT_DETAIL }), 409);
    }
    const personaVersion = personaVersions.get(id, parsed.data.versionId);
    if (!personaVersion) {
      return c.json(
        makeProblem("NOT_FOUND", { detail: "找不到这个人格版本，或者它不属于这个 Bot。" }),
        404,
      );
    }
    const updated = agents.update(id, { persona: personaVersion.persona });
    if (!updated) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
    logger.info("人格已回滚", { agentId: id, versionId: personaVersion.id });
    const summary = summarizeAgents(agents.list()).find((a) => a.id === id);
    return c.json({ agent: summary ?? { ...updated, sessionId: null, lastActiveAt: null } });
  });

  /**
   * 说话式改写人格：给一句要求，模型把整篇人格重写一遍。
   *
   * **不落库**：返回值只是草稿建议，用户点「用这一版」也只是替换弹层里的草稿，
   * 真正写进 Bot 仍然要经过保存。挂在 /v1/persona 而不是 /agents/:id 下，
   * 是因为新建 Bot 时还没有 id，说话式在那时也得能用。
   */
  app.post(`${API_PREFIX}/persona/rewrite`, async (c) => {
    const parsed = RewritePersonaInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "改写要求要 1-500 个字，人格最多 4000 字。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    const resolved = pickModel();
    if (resolved === null) {
      return c.json(
        makeProblem("MODEL_NOT_CONFIGURED", {
          detail: "还没有配置模型。点右上角「设置」，填上网关地址、模型名和 API Key。",
        }),
        409,
      );
    }

    try {
      const persona = await rewritePersona({
        provider: resolved.provider,
        model: resolved.model,
        persona: parsed.data.persona,
        instruction: parsed.data.instruction,
      });
      return c.json(RewritePersonaResult.parse({ persona }));
    } catch (error) {
      const detail = safeModelErrorDetail(error instanceof Error ? error.message : String(error));
      logger.warn("人格改写失败", { detail });
      return c.json(
        makeProblem("MODEL_UNAVAILABLE", { detail: `模型没能改写人格：${detail}`, retryable: true }),
        503,
      );
    }
  });

  /**
   * 归档一个 Bot（软删）。
   *
   * 默认 Bot 拒绝：ensureDefault() 在每次启动时都会把它恢复回来——
   * "删了又自己回来"比"不让删"更让人困惑。想换掉它，改名字和人格即可。
   */
  app.delete(`${API_PREFIX}/agents/:id`, (c) => {
    const id = c.req.param("id");
    if (id === "default") {
      return c.json(
        makeProblem("CONFLICT", {
          detail: "默认 Bot 不能归档。你可以改它的名字和人格；想换个主力，新建一个 Bot 就行。",
        }),
        409,
      );
    }
    const name = agents.get(id)?.name;
    // 归档前先记下它参与的会话：归档后 agents.get 就查不到它了，但会话本身还要清理
    const affected = sessions.list(id).map((session) => session.id);
    if (!agents.archive(id)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot，它可能已经被归档了。" }), 404);
    }
    // 它参与的每一个会话都不能再继续跑：归档一只群成员不等于让群聊继续对着空气说话
    for (const sessionId of affected) abandonSessionWork(sessionId);
    logger.info("Bot 已归档", { agentId: id, name, stoppedSessions: affected.length });
    return c.json({ archived: true });
  });

  /**
   * 把归档的 Bot 请回来。
   *
   * 名字是唯一索引（只对未归档的行生效）：归档一个 Bot 后又建了同名的新 Bot，
   * 恢复时必然撞名。这时不能替用户改名——两个"小明"谁是谁，只有用户知道。
   */
  app.post(`${API_PREFIX}/agents/:id/restore`, (c) => {
    const id = c.req.param("id");
    try {
      const restored = agents.restore(id);
      if (!restored) {
        return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个已归档的 Bot。" }), 404);
      }
      logger.info("Bot 已恢复", { agentId: id, name: restored.name });
      return c.json({ agent: summarizeAgents([restored])[0] });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return c.json(
          makeProblem("CONFLICT", {
            detail: "已经有一个同名 Bot 在列表里了。先给它改个名字，再恢复这个。",
          }),
          409,
        );
      }
      throw error;
    }
  });

  /**
   * 会话存在且没被归档。
   *
   * 软删之后 get() 仍然查得到它（历史与审计要靠这行记录），
   * 所以每个面向用户的接口都得自己判一次 deletedAt——
   * 否则"删掉"只是从列表里消失，点开旧链接还能接着聊。
   */
  function findLiveSession(id: string): SessionRow | null {
    const session = sessions.get(id);
    return session !== null && session.deletedAt === null ? session : null;
  }

  /**
   * 放弃一个会话里所有正在进行/等待中的工作。
   *
   * 删除会话或归档 Bot 时必须做这三件事：不 abort 的话回合会继续往一个用户已经
   * 放弃的会话里写消息、执行工具；不 expire 的话审批中心会挂着一张永远点不动的卡；
   * 不删断点的话重启后还会把操作悄悄执行掉。
   */
  function abandonSessionWork(sessionId: string): void {
    running.get(sessionId)?.abort();
    approvals.expireBySession(sessionId);
    journal.deleteBySession(sessionId);
    for (const [approvalId] of stuckResumes) {
      if (approvals.get(approvalId)?.sessionId === sessionId) stuckResumes.delete(approvalId);
    }
  }

  /**
   * 会话对外形状：原始行 + 参与者。
   *
   * 界面靠 participants 区分单聊与群聊、给消息署名。宿主在这里补，
   * 而不是让每个调用方自己查一遍——漏一个地方就是"群聊看起来像单聊"。
   */
  function toSessionDto(row: SessionRow) {
    return { ...row, participants: sessions.participants(row.id) };
  }

  /**
   * 一条审批是谁发起的。
   *
   * 群聊里同一会话有多只 Bot，先看审批自己记的 agent_id；
   * 升级前的老审批没有这一列，退回会话的主 Bot（那是当时唯一可能的人）。
   * 名字用 getAny：Bot 归档了，它当初想干什么仍然发生过。
   */
  function approvalAgentName(row: ApprovalRow): string | null {
    const id = row.agentId ?? sessions.get(row.sessionId)?.agentId ?? null;
    return id === null ? null : (agents.getAny(id)?.name ?? null);
  }

  app.post(`${API_PREFIX}/sessions`, async (c) => {
    // as: req.json() 的静态类型是 unknown/any；这里立刻过 zod，不再把裸值往下传
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawAgentId = body["agentId"] ?? "default";
    const parsed = CreateSessionInput.safeParse({
      agentId: typeof rawAgentId === "string" ? rawAgentId.trim() : rawAgentId,
      ...(body["title"] === undefined ? {} : { title: body["title"] }),
      ...(body["participantIds"] === undefined ? {} : { participantIds: body["participantIds"] }),
    });
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "agentId 必须是非空字符串，标题最多 200 字。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    const agentId = parsed.data.agentId;
    if (!agents.get(agentId)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot，它可能已经被删除了。" }), 404);
    }

    // 群聊参与者：去重后逐个确认还活着。已归档的 Bot 不能拉进群——
    // 它不会回话，用户却以为群里有两个人在听。
    const participantIds = [...new Set(parsed.data.participantIds ?? [])].filter((id) => id !== agentId);
    const missing = participantIds.filter((id) => !agents.get(id));
    if (missing.length > 0) {
      return c.json(
        makeProblem("NOT_FOUND", { detail: "参与者里有找不到或已归档的 Bot，刷新一下再试。" }),
        404,
      );
    }

    const session = sessions.create({
      agentId,
      title: parsed.data.title ?? null,
      ...(participantIds.length > 0 ? { participantIds } : {}),
    });
    return c.json({ session: toSessionDto(session) }, 201);
  });

  app.get(`${API_PREFIX}/sessions`, (c) => {
    const agentId = c.req.query("agentId") ?? undefined;
    return c.json({ sessions: sessions.list(agentId).map(toSessionDto) });
  });

  /**
   * 单个会话的摘要。
   *
   * 应用重启后，渲染器手里只有 agent.sessionId 这一个字符串：标题和群成员
   * 都在列表接口里，而用户可能一直不打开「对话」面板。没有这个接口，
   * 顶栏就一直是兜底的「新对话」，群聊徽标也不亮——数据没丢，界面在说谎。
   */
  app.get(`${API_PREFIX}/sessions/:id`, (c) => {
    const session = findLiveSession(c.req.param("id"));
    if (!session) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    return c.json({ session: toSessionDto(session) });
  });

  /**
   * 往群里加人。
   *
   * 上限与建群一致：每个参与者都要完整跑一轮，人越多等得越久、花得越多。
   * 已归档的 Bot 不加——它不会回话，用户却以为群里多了一个人在听。
   */
  app.post(`${API_PREFIX}/sessions/:id/participants`, async (c) => {
    const id = c.req.param("id");
    const session = findLiveSession(id);
    if (!session) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }

    const parsed = AddParticipantInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "agentId 必须是非空字符串。" }), 400);
    }
    const agentId = parsed.data.agentId;
    const bot = agents.get(agentId);
    if (!bot) {
      return c.json(
        makeProblem("NOT_FOUND", { detail: "找不到这个 Bot，它可能已经被归档或删除了。" }),
        404,
      );
    }

    // 已在群里就不算一次"加人"：幂等返回当前状态，不重复插行，也不刷 updated_at
    const current = sessions.participants(id);
    if (!current.includes(agentId)) {
      if (current.length >= GROUP_PARTICIPANTS_MAX) {
        return c.json(
          makeProblem("CONFLICT", {
            detail: `一个群最多 ${GROUP_PARTICIPANTS_MAX} 个人。每个人都要跑一整轮，再多就不是聊天了。`,
          }),
          409,
        );
      }
      sessions.addParticipant(id, agentId);
      // 只在这条真正插入的分支写提示：重复加人幂等返回时写会变成一屏"XX 加入了群聊"
      appendSystemMessage({ messages, bus }, { sessionId: id, text: `${bot.name} 加入了群聊` });
      logger.info("群聊加了人", { sessionId: id, agentId });
    }
    return c.json({ session: toSessionDto(session) });
  });

  /**
   * 请人退群。
   *
   * 主 Bot 不能退：会话的归属就是它，群列表、导出、审计都按它查。
   * 想让另一个 Bot 当主 Bot，是"新建一个对话"的事，不是改一行参与者。
   */
  app.delete(`${API_PREFIX}/sessions/:id/participants/:agentId`, (c) => {
    const id = c.req.param("id");
    const session = findLiveSession(id);
    if (!session) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    const agentId = c.req.param("agentId");
    if (agentId === session.agentId) {
      return c.json(
        makeProblem("CONFLICT", { detail: "主 Bot 不能退群：这个会话属于它。想换个归属，新建一个对话。" }),
        409,
      );
    }
    // 名字必须在删之前取：参与者行没了以后就只剩一个 id，提示里写不出"谁走了"
    const botName = agents.getAny(agentId)?.name ?? "某位同事";
    if (!sessions.removeParticipant(id, agentId)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "它不在这个群里。" }), 404);
    }
    appendSystemMessage({ messages, bus }, { sessionId: id, text: `${botName} 离开了群聊` });
    logger.info("群聊请人退群", { sessionId: id, agentId });
    return c.json({ session: toSessionDto(session) });
  });

  /**
   * 改标题。
   *
   * 直接改 title、不动 updated_at（语义同 store 的 rename）：改个名不等于刚聊过，
   * 否则把三个月前的旧对话改个名就会顶到列表最前面。
   */
  app.patch(`${API_PREFIX}/sessions/:id`, async (c) => {
    const id = c.req.param("id");
    const parsed = RenameSessionInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "标题要 1-100 个字。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    const session = findLiveSession(id);
    if (!session) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    sessions.rename(id, parsed.data.title);
    // rename 只写 title 一列，其余字段用刚读到的那份就是改完之后的状态
    return c.json({ session: { ...toSessionDto(session), title: parsed.data.title } });
  });

  /**
   * 删除会话（软删）。
   *
   * 不硬删：tool_audit 对 sessions 是 ON DELETE CASCADE，
   * 一行 DELETE 会把"它当时想干什么"的审计证据连同消息一起抹掉。
   */
  app.delete(`${API_PREFIX}/sessions/:id`, (c) => {
    const id = c.req.param("id");
    // archive 只处理活会话：不存在或已删都返回 false，正好对上 404
    if (!sessions.archive(id)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    // 删会话是"不要这场对话了"：正在跑的回合要停，等着点头的审批与断点一起收掉
    abandonSessionWork(id);
    logger.info("会话已归档", { sessionId: id });
    return c.json({ archived: true });
  });

  /**
   * 搜消息。
   *
   * q 必须显式校验：空串会让 LIKE '%%' 把整库正文捞回来，既慢又对用户没用；
   * 200 字以上不是搜索，是往 LIKE 里塞一整段文章。
   * agentId 必填：跨 Bot 的搜索会把"哪个助理知道这件事"这个信息搅乱。
   */
  app.get(`${API_PREFIX}/search`, (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (q === "" || q.length > SEARCH_QUERY_MAX_CHARS) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "搜索词要 1-200 个字。" }), 400);
    }
    const agentId = (c.req.query("agentId") ?? "").trim();
    if (agentId === "") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "要指定在哪个 Bot 的对话里搜。" }), 400);
    }

    // ?limit=abc → NaN；NaN 绑进 SQLite 会变成 LIMIT NULL（等于不限量）
    const rawLimit = Number(c.req.query("limit") ?? SEARCH_DEFAULT_LIMIT);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), SEARCH_MAX_LIMIT)
      : SEARCH_DEFAULT_LIMIT;

    return c.json(SearchResponse.parse({ hits: messages.search({ agentId, query: q, limit }) }));
  });

  app.get(`${API_PREFIX}/sessions/:id/messages`, (c) => {
    const id = c.req.param("id");
    if (!findLiveSession(id)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    }
    // ?limit=abc 会得到 NaN；SQLite 把 NaN 绑成 NULL，LIMIT NULL 等于不限量。
    // 历史接口有这个 clamp，这里之前漏了。
    const rawLimit = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 1000) : 200;
    return c.json({ messages: messages.listBySession(id, limit) });
  });

  /**
   * 导出会话为 Markdown。
   *
   * 为什么是文本不是 JSON 包：用户要的是"把这段对话发给人 / 存进笔记"，
   * .md 双击就能看；JSON 还得再写脚本解析。
   */
  app.get(`${API_PREFIX}/sessions/:id/export`, (c) => {
    const id = c.req.param("id");
    const session = findLiveSession(id);
    if (!session) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    // 群聊导出：顶部写参与者名单，每条消息署自己的作者
    const names = new Map<string, string>();
    for (const participantId of sessions.participants(id)) {
      const bot = agents.getAny(participantId);
      if (bot) names.set(participantId, bot.name);
    }
    const primaryName = agents.getAny(session.agentId)?.name ?? FALLBACK_BOT_NAME;
    const markdown = renderExport({
      title: session.title,
      botLabel: names.size > 1 ? [...names.values()].join("、") : primaryName,
      names,
      fallbackBotName: primaryName,
      exportedAt: Date.now(),
      messages: messages.listBySession(id, EXPORT_MAX_MESSAGES),
    });
    return c.body(markdown, 200, {
      "content-type": "text/markdown; charset=utf-8",
      // 文件名固定 ASCII：中文标题进 filename 在各家浏览器里编码不一致，会变成乱码
      "content-disposition": 'attachment; filename="hibot-chat.md"',
    });
  });

  /**
   * 发消息。同步跑完一个回合再返回（MVP）。
   *
   * 为什么不在这里流式返回：事件统一走 /v1/events 那一条 SSE（ADR-0005），
   * 渲染器只需要折叠一条流。命令返回时消息已落库，UI 可以立即重拉兜底。
   */
  app.post(`${API_PREFIX}/sessions/:id/messages`, async (c) => {
    const sessionId = c.req.param("id");
    if (!findLiveSession(sessionId)) {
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

    const startedTurnAt = Date.now();

    // 再查一次：上面那次校验与这里之间隔着 await，会话可能刚被删
    const session = findLiveSession(sessionId);
    if (!session) return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    /**
     * 这一轮由谁来回答。
     *
     * 单聊只有一个；群聊按参与者顺序依次回（主 Bot 先）。已归档的参与者跳过：
     * 它不在列表里，也没法执行工具——让它"占一个回复位"只会让用户白等。
     */
    const responders = liveResponders(sessionId);
    if (responders.length === 0) return c.json(noRespondersProblem(), 409);

    /**
     * @ 点名：群聊里被点到的人回话，其他人不抢答。
     *
     * 没点中任何人就全员回——"@" 打错一个名字时全员沉默，比全员回答更让人困惑。
     * 解析规则（全角/半角、长名优先）在 mentions.ts，纯函数可单测，不靠模型猜。
     */
    const mentionedIds = parseMentions(
      parsed.data.text,
      responders.map((a) => ({ id: a.id, name: a.name })),
    );
    const active =
      mentionedIds.length > 0
        ? responders.filter((a) => mentionedIds.includes(a.id))
        : responders;

    // 先全部解析成功再落用户消息：否则中途发现第二只 Bot 的网关没配，第一只已经回了半场，
    // 用户看到的是"群里只有一个人在"——那是假象，不是产品行为。
    const planned = resolveReplyPlans(active, responders.length);
    if ("detail" in planned) {
      return c.json(makeProblem("MODEL_NOT_CONFIGURED", { detail: planned.detail }), 409);
    }
    const plans = planned.plans;

    logger.info("回合开始", {
      sessionId,
      models: plans.map((p) => p.model),
      responders: plans.length,
      mentioned: mentionedIds.length > 0,
    });

    // 同一会话同时只允许一个回合：两条并行回合会交错写同一份消息流，
    // 而且后一条的 finally 会把前一条的取消器删掉，"停止"从此对它失效。
    if (running.has(sessionId)) {
      return c.json(
        makeProblem("CONFLICT", {
          detail: "这个会话还在回复上一条消息。等它结束，或者先点「停止」。",
        }),
        409,
      );
    }

    // 第一条消息顺手当标题：列表里一排"新对话"时，用户只能靠逐个点进去认。
    // 不能再先看上面那份 session 快照——它可能已经被并发的手动改名甩在后面；
    // 条件 UPDATE 才能保证用户刚起的名不会被随后到达的首条消息覆盖。
    const autoTitle = autoTitleFrom(parsed.data.text);
    // 纯空白消息（" "）过得了 min(1)，给它一个空标题还不如不给
    if (autoTitle !== "") sessions.renameIfUntitled(sessionId, autoTitle);

    const controller = new AbortController();
    running.set(sessionId, controller);
    try {
      // 用户消息只落一次。群聊里如果每只 Bot 都落一遍，历史里会出现三条一模一样的提问。
      appendUserMessage(
        { sessions, messages, bus },
        {
          sessionId,
          text: parsed.data.text,
          clientMessageId: parsed.data.clientMessageId,
        },
      );

      const assistantMessageIds = await runReplies({
        sessionId,
        userText: parsed.data.text,
        responders,
        plans,
        signal: controller.signal,
      });

      const lastMessageId = assistantMessageIds.at(-1) ?? "";
      logger.info("回合结束", {
        sessionId,
        durationMs: Date.now() - startedTurnAt,
        messageId: lastMessageId,
        replies: assistantMessageIds.length,
      });
      return c.json({ messageId: lastMessageId });
    } catch (error) {
      if (error instanceof DuplicateMessageError) {
        // 客户端重试了同一条消息。重复执行写/删是真实副作用，必须明确拒绝
        return c.json(
          makeProblem("CONFLICT", {
            detail: "这条消息已经发送过了，不会重复执行。",
            context: { userMessageId: error.userMessageId },
          }),
          409,
        );
      }
      // 不能把裸异常丢给 Hono：那会变成一句 "Internal Server Error"，
      // 而错误条正是要靠这句话告诉用户"网关挂了"还是"额度用完了"。
      // safeModelErrorDetail 会先擦掉可能回显的密钥再截断。
      const detail = safeModelErrorDetail(error instanceof Error ? error.message : String(error));
      logger.warn("回合异常结束", { sessionId, detail });
      return c.json(makeProblem("MODEL_UNAVAILABLE", { detail: `回复失败：${detail}` }), 500);
    } finally {
      // 只删自己的控制器：并发入口已经拦住了，但这条兜底让"谁的回合谁清理"始终成立
      if (running.get(sessionId) === controller) running.delete(sessionId);
      // 这一轮结束后，把同会话里"已批准但没执行"的断点接上（例如决定与回合抢跑时留下的）
      recoverApprovedCheckpoints(sessionId);
    }
  });

  /**
   * 重新生成一条用户消息的回复（HIB-060 的内联「重新生成」）。
   *
   * 和 POST /messages 的区别只有一个：用户消息已经落库，这次不再插一遍。
   * 为什么不能简单地再发一次同一条消息：写/删这类工具调用会被执行两次，
   * 而客户端又拿不到"上次到底跑没跑"的确定答案——只有宿主自己按库里的消息判。
   *
   * 什么时候允许：这条是活会话里的用户消息、它后面没有任何**已完成**的助手回复。
   * 失败留下的半截 assistant 消息不算完成，所以可以重跑；已经有回复的给 409，
   * 避免同一句话被回答两遍。
   */
  app.post(`${API_PREFIX}/sessions/:id/messages/:messageId/retry`, async (c) => {
    const sessionId = c.req.param("id");
    if (!findLiveSession(sessionId)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    }
    const messageId = c.req.param("messageId");
    const message = messages.get(messageId);
    // 别的会话的消息也当不存在：不能靠错误信息探出另一个会话里有什么
    if (message === null || message.sessionId !== sessionId) {
      return c.json(makeProblem("NOT_FOUND", { detail: "这条消息不在这个会话里。" }), 404);
    }
    if (message.role !== "user") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "只有用户消息可以重新生成。" }), 400);
    }
    if (messages.hasCompletedAssistantAfter(sessionId, message.seq)) {
      return c.json(
        makeProblem("CONFLICT", { detail: "这条消息已经有回复了，不用重新生成。" }),
        409,
      );
    }
    const userText = message.parts
      .filter((part) => part.kind === "text")
      .map((part) => part.content)
      .join("");
    if (userText.trim() === "") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "这条消息没有可重试的文本。" }), 400);
    }
    // 挂起的回合还占着这条会话：现在再跑一遍会和断点续跑抢同一份消息流
    if (journal.listBySession(sessionId).length > 0) {
      return c.json(
        makeProblem("CONFLICT", {
          detail: "这个会话有一个停在这里等审批的回合，先处理那条审批再重试。",
        }),
        409,
      );
    }
    if (running.has(sessionId)) {
      return c.json(
        makeProblem("CONFLICT", {
          detail: "这个会话还在回复上一条消息。等它结束，或者先点「停止」。",
        }),
        409,
      );
    }

    const responders = liveResponders(sessionId);
    if (responders.length === 0) return c.json(noRespondersProblem(), 409);
    // 重放原来的点名语义：原话里 @ 了谁，这次还是只让谁回
    const mentionedIds = parseMentions(
      userText,
      responders.map((a) => ({ id: a.id, name: a.name })),
    );
    const active =
      mentionedIds.length > 0
        ? responders.filter((a) => mentionedIds.includes(a.id))
        : responders;
    const planned = resolveReplyPlans(active, responders.length);
    if ("detail" in planned) {
      return c.json(makeProblem("MODEL_NOT_CONFIGURED", { detail: planned.detail }), 409);
    }

    const startedTurnAt = Date.now();
    logger.info("重新生成", { sessionId, messageId, responders: planned.plans.length });

    const controller = new AbortController();
    running.set(sessionId, controller);
    try {
      const assistantMessageIds = await runReplies({
        sessionId,
        userText,
        responders,
        plans: planned.plans,
        signal: controller.signal,
        historyUpToSeq: message.seq,
      });
      const lastMessageId = assistantMessageIds.at(-1) ?? "";
      logger.info("重新生成结束", {
        sessionId,
        messageId,
        durationMs: Date.now() - startedTurnAt,
        replies: assistantMessageIds.length,
      });
      return c.json({ messageId: lastMessageId });
    } catch (error) {
      // 与发消息一致：错误条要读到人话原因，而不是 Hono 的 "Internal Server Error"
      const detail = safeModelErrorDetail(error instanceof Error ? error.message : String(error));
      logger.warn("重新生成失败", { sessionId, messageId, detail });
      return c.json(makeProblem("MODEL_UNAVAILABLE", { detail: `重新生成失败：${detail}` }), 500);
    } finally {
      if (running.get(sessionId) === controller) running.delete(sessionId);
      recoverApprovedCheckpoints(sessionId);
    }
  });

  // ── 后台任务 ────────────────────────────────────────────────
  // run_command 超过 5 秒会转成后台 job。这三个接口回答用户三个问题：
  // 还在跑吗、输出到哪了、能不能停。

  /**
   * 任务列表。
   *
   * 已结束的也列出来（服务里只保留最近 20 个）：刚退出的那个最需要被看到一次输出，
   * 列表里立刻消失等于让用户永远失去它的结果。
   */
  app.get(`${API_PREFIX}/jobs`, (c) => c.json({ jobs: jobs.list() }));

  /**
   * 读任务输出（增量）。
   *
   * offset 是"上次读到的字符位置"：
   * - 非法值退 0 而不是 400——客户端把游标弄坏了，返回全量它能自己恢复，报错只会让它卡死；
   * - 越界钳到当前输出末尾——原样返回的话 nextOffset 会停在越界值，客户端再也拿不到新输出。
   */
  app.get(`${API_PREFIX}/jobs/:id`, (c) => {
    const id = c.req.param("id");
    const snapshot = jobs.get(id);
    if (!snapshot) {
      return c.json(makeProblem("NOT_FOUND", { detail: JOB_NOT_FOUND_DETAIL }), 404);
    }

    const rawOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(rawOffset)
      ? Math.min(Math.max(Math.trunc(rawOffset), 0), snapshot.outputChars)
      : 0;

    const output = jobs.read(id, offset);
    // get 与 read 之间任务可能刚好被清理（结束的只留最近 20 个）。这时按不存在处理，
    // 而不是返回一个 snapshot 都拼不出来的空对象。
    if (!output) {
      return c.json(makeProblem("NOT_FOUND", { detail: JOB_NOT_FOUND_DETAIL }), 404);
    }
    return c.json(output);
  });

  /**
   * 停止任务。
   *
   * 幂等：已经结束（或根本没这个 id）返回 killed=false，不当错误。
   * "停止"按钮被点两下、或者任务恰好在点击前自己退出了，都是常态。
   */
  app.post(`${API_PREFIX}/jobs/:id/kill`, (c) => c.json({ killed: jobs.kill(c.req.param("id")) }));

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

  // ── 多网关 ────────────────────────────────────────────────
  // 每只 Bot 可以有自己的网关与密钥：便宜模型做初稿、贵模型做终稿。
  // 所有响应都只有密钥尾号，明文一步都不出这个进程。

  app.get(`${API_PREFIX}/settings/providers`, (c) => c.json(model.providers()));

  /** 新建网关。第一个自动成为默认网关，否则新 Bot 会像"没配模型"一样不能聊。 */
  app.post(`${API_PREFIX}/settings/providers`, async (c) => {
    const parsed = SaveProviderInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "名称 1-40 字，地址要以 http:// 或 https:// 开头，模型名不能为空。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }
    const provider = model.createProvider(parsed.data);
    logger.info("网关已添加", {
      providerId: provider.id,
      baseURL: provider.baseURL,
      model: provider.model,
      keyTail: provider.keyTail,
    });
    return c.json({ provider }, 201);
  });

  app.patch(`${API_PREFIX}/settings/providers/:id`, async (c) => {
    const parsed = SaveProviderInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "名称 1-40 字，地址要以 http:// 或 https:// 开头，模型名不能为空。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }
    const op = model.updateProvider(c.req.param("id"), parsed.data);
    if (!op.ok) {
      return c.json(
        makeProblem(op.code === "not_found" ? "NOT_FOUND" : "CONFLICT", { detail: op.message }),
        op.code === "not_found" ? 404 : 409,
      );
    }
    return c.json({ provider: op.provider });
  });

  /** 设默认网关：没单独挑网关的 Bot 与新建的 Bot 都用它 */
  app.post(`${API_PREFIX}/settings/providers/:id/default`, (c) => {
    const op = model.setDefaultProvider(c.req.param("id"));
    if (!op.ok) {
      return c.json(makeProblem("NOT_FOUND", { detail: op.message }), 404);
    }
    return c.json(model.providers());
  });

  app.delete(`${API_PREFIX}/settings/providers/:id`, (c) => {
    const op = model.removeProvider(c.req.param("id"));
    if (!op.ok) {
      return c.json(
        makeProblem(op.code === "not_found" ? "NOT_FOUND" : "CONFLICT", { detail: op.message }),
        op.code === "not_found" ? 404 : 409,
      );
    }
    logger.info("网关已删除", { providerId: c.req.param("id") });
    return c.json({ removed: true });
  });

  /** 测某个网关通不通。不传 id 就测默认的（旧界面的「测试连接」）。 */
  app.post(`${API_PREFIX}/settings/providers/:id/test`, async (c) => {
    return c.json(await model.testProvider(c.req.param("id")));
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
    const rows = sessionId ? approvals.listPending(sessionId) : approvals.listPendingAll();
    // 待办卡也要写清"是谁想干"：群聊里多个 Bot 共用一个会话，用户得知道在批谁
    const names = new Map<string, string | null>();
    const dtoOf = (row: ApprovalRow, resumeError?: string): ApprovalSummary => {
      const name = approvalAgentName(row);
      names.set(row.sessionId, name);
      return toApprovalDto(row, name, resumeError);
    };
    const list = rows.map((row) => dtoOf(row));
    // 已批准但续跑不起来的断点不是"等用户决定"，但也不能就这么消失：
    // 它带着 resumeError 混在待办里，用户才知道那件事还没执行、该去恢复什么。
    for (const [approvalId, reason] of stuckResumes) {
      if (rows.some((row) => row.id === approvalId)) continue;
      const row = approvals.get(approvalId);
      if (!row) continue;
      if (sessionId !== undefined && row.sessionId !== sessionId) continue;
      list.push(dtoOf(row, reason));
    }
    return c.json({ approvals: list });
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

  /**
   * 已处理的审批（批准/拒绝/超时）。
   *
   * 待审批面板只回答"现在有几件事等我"，回答不了"上周它想删我什么、我拒了没有"。
   * 这个接口就是给后一个问题用的。
   */
  app.get(`${API_PREFIX}/approvals/history`, (c) => {
    // 这里只读，不做过期清理：打开历史顺手把某条待办改成过期，
    // 而界面那份待办列表还是旧快照，就会留下一张点不动的卡。
    // 过期清理由待办查询（GET /v1/approvals）与启动流程负责。
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
    const rows = approvals.listHistoryAll(limit);

    // 用户认的是 Bot 的名字；群聊里一条会话对应多只 Bot，必须按审批自己记的 agent_id 查。
    // 同一条审批只查一次名字（limit 最多 200 条）。
    const agentNames = new Map<string, string | null>();
    const nameOf = (row: ApprovalRow): string | null => {
      const key = row.agentId ?? row.sessionId;
      if (!agentNames.has(key)) agentNames.set(key, approvalAgentName(row));
      return agentNames.get(key) ?? null;
    };

    return c.json({
      approvals: rows.map((row) => toApprovalDto(row, nameOf(row))),
    });
  });

  app.delete(`${API_PREFIX}/grants/:fingerprint`, (c) => {
    const fingerprint = c.req.param("fingerprint");
    const revoked = grants.remove(fingerprint);
    // 审计日志里记指纹前 12 位就够定位，完整指纹没有额外价值
    if (revoked) logger.info("授权已撤销", { fingerprint: fingerprint.slice(0, 12) });
    return c.json({ revoked });
  });

  type ResumeBlocker = "busy" | "not_resumable";

  /** 这个断点现在能不能续：忙和跑不起来要分开回答，前端提示完全不同。 */
  function resumeBlocker(row: JournalRow): ResumeBlocker | null {
    // 已有回合在跑：绝不能覆盖 running 里的控制器，否则"停止"会停错回合，
    // 原来那一轮结束后还会把自己的控制器从 map 里删掉（比较身份后不会，但 map 已被覆盖）
    if (running.has(row.sessionId)) return "busy";
    return planResume(row) === null ? "not_resumable" : null;
  }

  /**
   * 从断点续跑一条已决定的审批（HIB-064）。
   *
   * 返回 ok:false 表示这趟没跑：会话还在回复另一条消息（busy），或者断点已经
   * 跑不起来了（Bot 被归档、会话被删、网关没了）。调用方必须把后者如实告诉用户——
   * 最坏的一种谎是回 200 然后什么都不做。
   *
   * 同一个审批只允许一趟在跑：resuming 里存着那一趟的 Promise，后来的调用直接复用它。
   * 断点在工具执行完之后才删，所以"删与执行之间"不再有第二个请求能钻的窗口。
   */
  function resumeApproval(
    row: JournalRow,
    decision: ApprovalDecision,
  ): { ok: true; done: Promise<void> } | { ok: false; code: ResumeBlocker; message: string } {
    const existing = resuming.get(row.approvalId);
    if (existing !== undefined) return { ok: true, done: existing };

    const blocker = resumeBlocker(row);
    if (blocker === "busy") {
      return { ok: false, code: "busy", message: "这个会话还在回复另一条消息" };
    }
    const plan = planResume(row);
    if (plan === null) {
      return { ok: false, code: "not_resumable", message: "这个断点已经接不上了（会话被删、Bot 被归档或网关没了）。" };
    }

    // 续跑也是一次回合：用户点「停止」必须能停掉它，否则一个跑歪的续跑只能等它自己结束。
    // 上面已经确认没有别的回合并发在跑，这里 set 不会覆盖任何人的控制器。
    const controller = new AbortController();
    running.set(row.sessionId, controller);

    const run = (async () => {
      // 续跑也是"这只 Bot 正在回复"：没有名字的旧断点不发，避免界面上凭空冒出一个无名指示
      const typingAgentId = row.agentId;
      if (typingAgentId !== null) {
        bus.emit({ type: "agent.typing", sessionId: row.sessionId, agentId: typingAgentId, active: true });
      }
      try {
        await resumeTurn(turnDeps(plan.tier), row, decision, {
          provider: plan.provider,
          model: plan.model,
          signal: controller.signal,
        });
      } catch (error) {
        // 续跑失败不能静默：断点可能已经消费，用户必须知道它没跑完
        logger.error("回合续跑失败", {
          approvalId: row.approvalId,
          sessionId: row.sessionId,
          detail: error instanceof Error ? error.message : String(error),
        });
        bus.emit({
          type: "error",
          code: "RESUME_FAILED",
          message: `接上那段对话时出错了：${error instanceof Error ? error.message : String(error)}`,
          retryable: false,
        });
      } finally {
        if (typingAgentId !== null) {
          bus.emit({ type: "agent.typing", sessionId: row.sessionId, agentId: typingAgentId, active: false });
        }
        resuming.delete(row.approvalId);
        // 只删自己那个：期间用户可能已经开始了一个新回合
        if (running.get(row.sessionId) === controller) running.delete(row.sessionId);
      }
    })();
    resuming.set(row.approvalId, run);
    return { ok: true, done: run };
  }

  /**
   * 启动恢复：把"审批已批准、但断点还在"的回合接着跑完。
   *
   * 这是进程在"用户点完批准"和"工具真正执行"之间被杀留下的现场。不处理的话，
   * 审批是终态（点不了第二次），断点永远躺着，操作永远不执行。
   *
   * 跑不起来的（Bot 被归档、网关没了）不删断点，记进 stuckResumes，
   * 由 GET /v1/approvals 带 resumeError 如实告诉用户。
   */
  function recoverApprovedCheckpoints(sessionId?: string): void {
    let rows: JournalRow[];
    try {
      rows = sessionId === undefined ? journal.listAll() : journal.listBySession(sessionId);
    } catch (error) {
      // 一条坏断点不该让宿主起不来；续跑要完整现场，但启动扫描可以跳过并留日志
      logger.error("启动恢复扫描断点失败", {
        sessionId: sessionId ?? null,
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const row of rows) {
      // 会话删了就不再有"待执行"：断点是上一场对话的现场
      if (findLiveSession(row.sessionId) === null) {
        journal.delete(row.id);
        continue;
      }
      const approval = approvals.get(row.approvalId);
      if (!approval) {
        // 审批被删意味着会话被清理过：断点没有可执行的东西
        journal.delete(row.id);
        continue;
      }
      // pending/suspended 等用户决定；denied/expired 确定不执行，断点作废
      if (approval.status !== "approved_once" && approval.status !== "approved_always") {
        if (approval.status !== "pending" && approval.status !== "suspended") journal.delete(row.id);
        continue;
      }
      const decision = readDecision(approval.status);
      if (decision === null) continue;

      const blocker = resumeBlocker(row);
      if (blocker !== null) {
        stuckResumes.set(
          row.approvalId,
          blocker === "busy"
            ? "这个会话还在回复另一条消息，这个操作尚未执行。等它结束后重启应用会自动重试。"
            : "操作已批准但没能执行：会话被删、Bot 被归档或网关没了。恢复 Bot / 配好网关后重启应用。",
        );
        continue;
      }
      const started = resumeApproval(row, decision);
      if (started.ok) {
        stuckResumes.delete(row.approvalId);
        logger.info("续跑已批准但未执行的断点", { approvalId: row.approvalId, sessionId: row.sessionId });
      } else {
        stuckResumes.set(row.approvalId, started.message);
      }
    }
  }

  /**
   * 审批决定。这是唯一能放行工具的入口，所以幂等与状态校验都在这里做。
   *
   * 出口有三条：
   * - 回合还活着（有内存等待者）：落终态 → 叫醒它，回合自己从库里读决定
   * - 回合挂起了（有断点、没等待者）：落终态 → 从断点续跑
   * - 两者都没有：等不到人也没人能续，标超时并明确拒绝
   */
  app.post(`${API_PREFIX}/approvals/:id/decide`, async (c) => {
    const id = c.req.param("id");
    const parsed = DecideApprovalInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "决定只能是 once / always / deny。" }), 400);
    }

    const approval = approvals.get(id);
    if (!approval) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这条审批。" }), 404);
    // suspended 也是"等你决定"：它是重启后挂起的回合，用户的动作没有区别
    if (approval.status !== "pending" && approval.status !== "suspended") {
      return c.json(makeProblem("APPROVAL_ALREADY_DECIDED", { detail: "这条审批已经处理过了。" }), 409);
    }
    if (Date.now() > approval.expiresAt) {
      approvals.expireStale();
      return c.json(makeProblem("APPROVAL_EXPIRED", { detail: "这条审批已超时，请重新发起操作。" }), 409);
    }

    const waiter = waiters.get(id);
    // 有等待者 = 回合还活着；没等待者但有断点 = 回合挂起了。两条路都要能走通
    const checkpoint = waiter === undefined ? journal.getByApproval(id) : undefined;
    if (waiter === undefined && checkpoint === undefined) {
      // 既没等待者也没断点：这个回合确实没了，标记超时而不是假装答应
      approvals.expireStale();
      return c.json(
        makeProblem("APPROVAL_EXPIRED", { detail: "这条审批对应的操作已经不在运行了。" }),
        409,
      );
    }

    // 续跑前的预检必须在 CAS 之前：先把审批写成 approved 再发现"会话还在跑"
    // 会把它永久留在终态，而这一趟又没法执行——就成了一条点不动也跑不了的记录。
    const blocker = checkpoint === undefined ? null : resumeBlocker(checkpoint);
    if (blocker === "busy") {
      return c.json(makeProblem("CONFLICT", { detail: "这个会话还在回复另一条消息" }), 409);
    }
    if (blocker === "not_resumable") {
      return c.json(
        makeProblem("TASK_NOT_RESUMABLE", {
          detail: "这条审批对应的回合已经接不上了（会话被删、Bot 被归档或网关没了）。请重新发起操作。",
        }),
        409,
      );
    }

    // 先把状态落到终态，再唤醒/续跑：两个同时到达的 decide 只有一个能过 CAS，
    // 否则用户会看到两次"成功"，实际只有一次生效。CAS 覆盖 pending 与 suspended。
    const decided = approvals.decide(id, parsed.data.decision);
    if (!decided || decided.status === "pending" || decided.status === "suspended") {
      return c.json(makeProblem("APPROVAL_ALREADY_DECIDED", { detail: "这条审批已经被处理过了。" }), 409);
    }

    if (waiter !== undefined) {
      waiter();
      return c.json({ approvalId: id, decision: parsed.data.decision });
    }

    // 挂起的回合：从断点接着跑。这里不 await 整趟——续跑可能很长（模型要重新请求），
    // 让 HTTP 一直挂着，用户点完按钮后界面会以为网络卡了。事件会通过 SSE 推过去。
    // checkpoint 在 waiter === undefined 分支里一定存在（上面已判过两种都没有的情况）。
    const resumed = checkpoint === undefined ? null : resumeApproval(checkpoint, parsed.data.decision);
    if (resumed === null || !resumed.ok) {
      // 极小概率的竞态：预检之后另一条消息抢到了 running。审批已是终态，断点留着，
      // 让 GET /v1/approvals 如实报“尚未执行”，而不是假装成功。
      if (resumed !== null) stuckResumes.set(id, resumed.message);
      return c.json(
        makeProblem(resumed?.code === "busy" ? "CONFLICT" : "TASK_NOT_RESUMABLE", {
          detail: resumed?.message ?? "这条审批对应的回合已经接不上了。请重新发起操作。",
        }),
        409,
      );
    }

    return c.json({ approvalId: id, decision: parsed.data.decision, resumed: true });
  });

  // 启动时把“审批已批准、但工具还没执行”的断点接上。必须在所有函数定义之后调用：
  // 恢复本身会走 resumeApproval → turnDeps，依赖上面的闭包。
  recoverApprovedCheckpoints();

  return app;
}

/** 生成一个进程唯一的访问令牌 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}
