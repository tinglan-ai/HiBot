import { randomBytes } from "node:crypto";
import { join } from "node:path";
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
  MEMORY_PROMPT_BUDGET,
  ModelCapabilities,
  type AgentPolicy,
  type PermissionSettings,
  ProviderModels,
  UpdateSessionInput,
  RewritePersonaInput,
  RewritePersonaResult,
  RollbackPersonaInput,
  SaveImageSettingsInput,
  SaveModelSettingsInput,
  SavePermissionInput,
  SaveProviderInput,
  SearchResponseWithTitles,
  SearchScope,
  SendMessageInput,
  SessionMessagesResponse,
  StopTaskResult,
  TaskList,
  TaskOutput,
  TaskSummary,
  UpdateAgentInput,
  UpdateCompactionRequest,
  UsageResponse,
  makeProblem,
  parseCompactionPayload,
} from "@hibot/protocol";
import type { LlmProvider } from "@hibot/llm";
import type {
  AgentRow,
  ApprovalRow,
  createGroupSummariesRepo,
  createTransferRepo,
  MessageRow,
  PartRow,
  SessionRow,
  TaskRunRow,
  MemoryService,
  FileSnapshotsRepo,
} from "@hibot/store";
import { newId } from "@hibot/store";
import { tierRank, type JobService, type PermissionTier, type SkillToolHandle } from "@hibot/tools";
import { createBudgetRoutes, readBudgetSettings } from "./routes/budget.js";
import { createDiagnosticsRoutes } from "./routes/diagnostics.js";
import { createGroupSummaryRoutes } from "./routes/group-summary.js";
import { createBudgetGate } from "./budget.js";
import { createResumeRoutes, TASK_RESUMABLE } from "./routes/resume.js";
import { mountRules } from "./routes/rules.js";
import { createSkillRoutes } from "./routes/skills.js";
import { createTaskStepsRoutes } from "./routes/task-steps.js";
import { createTransferRoutes } from "./routes/transfer.js";
import { createUpdateRoutes } from "./routes/update.js";
import { AvatarValidationError, type AvatarStore } from "./avatars.js";
import { createBlobStore } from "./blobs.js";
import { referencedBlobIds } from "./image-refs.js";
import type { ImageProvider } from "./image-provider.js";
import { readGlobalTier, writeGlobalTier } from "./config.js";
import { readContextSettings, writeContextSettings } from "./context-settings.js";
import type { EventBus } from "./events.js";
import { ModelCatalogError, type ModelCatalog } from "./model-catalog.js";
import type { ModelRuntime } from "./model-runtime.js";
import type { Logger } from "./logger.js";
import {
  DuplicateMessageError,
  appendUserMessage,
  resumeTurn,
  runAssistantTurn,
  type RunTurnDeps,
} from "./turn.js";
import { DELEGATION_HINT, parseMentions, pickDelegation } from "./mentions.js";
import { describeApproval } from "./approval-info.js";
import { mergeableApprovalIds } from "./approval-merge.js";
import { appendSystemMessage } from "./notices.js";
import { rewritePersona } from "./persona-rewrite.js";
import {
  UNKNOWN_PROVIDER_LABEL,
  estimateCost,
  priceFor,
  summarizeByProvider,
  summarizeUsage,
  type UsageRepo,
} from "./usage.js";
import { GROUP_REPLY_CONCURRENCY, createRecovery, runInPool } from "./recovery.js";
import { createMemoryRoutes, bindMemory } from "./memory-routes.js";
import { createFileHistory } from "./file-history.js";
import { createRunRoutes } from "./routes/runs.js";
import type { RuleScheduler } from "./rules.js";
import { isModelAllowed, readPolicy, stricterTier, tighterBudget } from "./policy.js";
import {
  composeSkillInvocation,
  parseSkillInvocation,
  scanSkills,
  skillCatalogLines,
  readSkillBodyOrRef,
} from "./skills.js";
import type {
  AgentsRepo,
  AgentSkillsRepo,
  ApprovalsRepo,
  AuditRepo,
  GrantsRepo,
  JournalRepo,
  MessagesRepo,
  PersonaRepo,
  RulesRepo,
  SessionsRepo,
  TasksRepo,
  TurnPlansRepo,
} from "./ports.js";

export interface BuildAppOptions {
  token: string;
  startedAt: number;
  version: string;
  /**
   * 启动安装器并退出（自动更新的最后一步）。
   *
   * 不注入时 POST /v1/update/apply 会如实说"这个运行方式不能自动更新"——
   * 宿主可能跑在 CLI 模式，那里没有安装器可启动。
   */
  applyUpdate?: (input: { setupPath: string; version: string }) => Promise<void>;
  bus: EventBus;
  sessions: SessionsRepo;
  messages: MessagesRepo;
  approvals: ApprovalsRepo;
  grants: GrantsRepo;
  /** 每次工具调用都写一行，只追加不修改（《10-架构/04》§7 红线 3） */
  audit: AuditRepo;
  /** 回合断点：重启后靠它把挂起的回合接着跑完（HIB-064） */
  journal: JournalRepo;
  /** 群聊回合计划：重启后把没轮的参与者接着跑完（且不重跑已完成的） */
  turnPlans: TurnPlansRepo;
  /** 显式注入的 provider（测试 / E2E / 强制 mock）。给了就永远用它，不再看用户配置 */
  provider?: LlmProvider;
  defaultModel: string;
  /** 用户自己配的模型（baseURL + 模型名 + 密钥）。没注入 provider 时走这里 */
  model: ModelRuntime;
  /** 网关模型清单缓存。设置面板的「获取模型列表」走它，密钥只在宿主进程里出现 */
  modelCatalog: ModelCatalog;
  /** 已脱敏、已轮转的宿主日志 */
  logger: Logger;
  /** 后台命令服务。run_command 超过 5 秒会把命令交给它 */
  jobs: JobService;
  /** 任务中心台账。和 jobs 的区别：它落库，跨重启 */
  tasks: TasksRepo;
  /**
   * 用量台账（M3「可靠」）。
   *
   * 必填而不是可选：漏传的话回合照跑、账一条都不记，而界面上只是"用量为 0"——
   * 那是查不出原因的静默失效。必填至少让接线错误在类型检查这一关就炸出来。
   */
  usage: UsageRepo;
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
  /**
   * 生图（另一个网关）。不注入时生图设置接口整体不挂载。
   *
   * 和 avatars 一样可选：一半的单测与 CLI 不需要生图，为了它们都得造一份临时密钥库
   * 不值得。但 blob 读取接口总是挂载——它是纯文件读，没有配置可讲。
   */
  image?: ImageProvider;
  /**
   * 长期记忆（《10-架构/03》§5）。不注入时记忆工具会明说"宿主没提供"，接口整体不挂载。
   *
   * 必填会更安全，但一半的单测与 CLI 都不需要记忆——为了它们都得造一份临时目录不值得。
   * 折中是"不注入就明说"，而不是"不注入就静默什么都不做"。
   */
  memory?: MemoryService;
  /**
   * 【仅测试】让 GET /v1/agents 的前 N 次请求返回 500。
   *
   * 存在的唯一理由是 E2E 要复现债务表点名的"假空态"：
   * 启动时 listAgents 失败一次，左栏会停在「没有 Bot」，而它其实只是没拉到。
   * 生产路径永不传这个字段（startHost 只从环境变量 HIBOT_FAIL_AGENTS 读，
   * 而那个变量没有任何产品代码会设置）。
   */
  agentsFailures?: number;
  /**
   * 数据目录。预算设置与导出包都落在这里，和 providers 配置同一层。
   *
   * 必填：漏传会让预算读写静默失效（读不到 → 永远"不限"），
   * 那正是最不该静默的一类失效。
   */
  dataDir: string;
  /**
   * 导出/导入的落库侧。
   *
   * 和 usage 一样必填：导入必须是**一个事务**（半套数据比没导进来更难收拾），
   * 而各仓储自己的 insert 会开 BEGIN，拼不成一个事务。漏传的话导出会静默少一半数据，
   * 那种失效在界面上看不出来，必填至少让接线错误在类型检查这一关炸出来。
   */
  transfer: ReturnType<typeof createTransferRepo>;
  /**
   * 群聊摘要（M3）。
   *
   * 和 avatars 一样可选：不注入时摘要接口整体不挂载。没接库的一侧硬塞一个空仓储，
   * 会让"摘要在重启后消失"这种事到重启之后才暴露；不挂载至少是当场就能发现的缺失。
   */
  groupSummaries?: ReturnType<typeof createGroupSummariesRepo>;
  /**
   * 定时规则（PRD E7）。不传 = 整块不挂载：一半的单测与 CLI 不需要定时任务，
   * 为了它们都得造一个库不值得；而"没挂载"比"挂了一个永远空着的列表"更容易发现缺线。
   */
  rules?: RulesRepo;
  /** Skill enablement metadata and the home directory containing skills/. */
  skills?: AgentSkillsRepo;
  homeDir?: string;
  /**
   * 文件快照（B0「撤销这一轮」）。
   *
   * 必填而不是可选：漏传的后果是"撤销"整块静默消失（没有记录 → 界面不给按钮），
   * 而用户只会觉得这个功能没做。必填至少让接线错误在类型检查这一关炸出来。
   */
  fileSnapshots: FileSnapshotsRepo;
  /**
   * 调度器建好之后交出去。start()/stop() 必须由宿主的生命周期管：
   * 关窗后还留着定时器，到点会往一个已经关闭的库里写一行，日志里只会是一串异常。
   */
  onRuleScheduler?: (scheduler: RuleScheduler | null) => void;
}

/** 审批等不到决定时的兜底（与 turn.ts 的 TTL 一致） */
const APPROVAL_WAIT_MS = 60 * 60 * 1000;

/** 自动标题最多取这么多字：够认出话题，又不至于把半条消息塞进列表 */
const AUTO_TITLE_MAX_CHARS = 30;

/** 乐观并发校验失败时的统一说法：用户能照着做的是"刷新"，不是理解 409 */
const STALE_AGENT_DETAIL = "这个 Bot 刚在别处改过，刷新一下再改";

/** 任务被清理后的统一说法（列表只留最近 20 个结束的 job） */
const JOB_NOT_FOUND_DETAIL = "找不到这个后台任务，它可能已经结束并被清理了。";

/** 任务中心查不到记录时的统一说法 */
const TASK_NOT_FOUND_DETAIL = "找不到这个任务。它可能已经被删除，或者链接里的 id 不对。";

/** 任务列表默认/最大条数。任务中心是"最近干过什么"，不是全量归档 */
const TASK_LIST_DEFAULT_LIMIT = 50;
const TASK_LIST_MAX_LIMIT = 200;

/**
 * 宿主重启后旧输出去哪了的说明。
 *
 * 这句话必须出现在界面上，不能只是留白：用户会以为任务没输出，
 * 而真相是进程内的输出缓冲随宿主一起没了，任务本身还做完了。
 */
const TASK_OUTPUT_LOST_NOTE = "宿主重启前的输出不再可读";

/**
 * 实际生效的档位：Bot 的档位只能收紧，不能放大（《10-架构/04》§3.1）。
 *
 * 取更严的那个而不是直接信 agent.tier：全局档位是宿主启动时的安全边界，
 * 一个 Bot 的配置不该能把它撬开。反过来，Bot 设成只读就必须真的是只读——
 * 以前这个字段存了、能改，但一次都没被读过。
 */
function effectiveTier(globalTier: PermissionTier, agent: AgentRow): PermissionTier {
  return tierRank(agent.tier) < tierRank(globalTier) ? agent.tier : globalTier;
}

/**
 * 查询串里的 epoch ms。
 *
 * 三种结果必须分开：没传（不限）、传了合法的（用它）、传坏了（"bad"，让上层回 400）。
 * 把坏值当成 undefined 处理就等于"从 1970 年算起"或"不限时间"，
 * 用户拿到的数字既不是今天也不是全部，却没有任何提示。
 */
function parseEpochQuery(raw: string | undefined): number | undefined | "bad" {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : "bad";
}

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

/**
 * 地址能不能真的解析成 URL。
 *
 * 协议层的正则只保证"以 http(s):// 开头、没有空格"，而 `https://%` 这种东西也满足它。
 * 宿主拿不准的地址不该一路存进配置：用户会在点了"生成"之后等一分钟才看到失败。
 */
function isParseableUrl(value: string): boolean {
  try {
    // 解析成功还不够：协议必须是 http(s)，否则 fetch 会去走 file:/data: 之类
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** 导出件里说话人的标签。用户一侧固定是「你」，助手一侧用 Bot 当前的名字 */
const EXPORT_USER_LABEL = "你";

/** 会话没起过名时导出标题 */
const UNTITLED_EXPORT = "未命名对话";

/** 会话挂着的 Bot 查不到时的兜底名字（Bot 已被归档，或是历史数据） */
const FALLBACK_BOT_NAME = "HiBot";

/**
 * 导出分页取历史时每页多少条。
 *
 * 导出是"把整个对话带走"，所以走循环翻页而不是沿用列表接口那 200 条默认值；
 * 一页 1000 条是内存与往返次数的折中（一万条十页）。
 */
const EXPORT_PAGE_SIZE = 1_000;

/**
 * 一次导出最多带走多少条消息。
 *
 * 导出必须完整——数据都在库里，截断只会让用户以为拿走了全部。
 * 这个上限只防几十万条一口气进内存把窗口卡死；真撞上时在 Markdown 顶部
 * 明确写"只导出了最近 N 条"，绝不静默丢历史。
 */
const EXPORT_MAX_MESSAGES = 100_000;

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
  /**
   * 真的被上限截断时的说明。
   *
   * 截断本身不可怕，可怕的是用户以为导出了全部——所以它必须写进文件，
   * 而不是只留在服务器日志里。
   */
  truncatedNote?: string;
}): string {
  const rawTitle = input.title?.trim() ?? "";
  const title = rawTitle === "" ? UNTITLED_EXPORT : rawTitle;
  const note = input.truncatedNote === undefined ? "" : `\n\n> ⚠️ ${input.truncatedNote}`;
  const header = `# ${title}\n\n> Bot：${input.botLabel} · 导出时间：${localIso(input.exportedAt)}${note}\n\n---`;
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
  workspaceRoot: string,
  resumeError?: string | null,
): ApprovalSummary {
  return ApprovalSummary.parse({
    ...row,
    agentName,
    // 影响面派生自落库的 argsRaw：历史记录没有原始参数之外的东西可依，
    // 而 describeApproval 只返回路径与一句后果，不把参数内容带出去。
    ...describeApproval(row.toolName, row.argsRaw, workspaceRoot),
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
 * 任务行转 DTO。
 *
 * agentName 从 agents 表现查：任务表只存 id，Bot 改名后任务列表应该显示新名字。
 * 用 getAny 而不是 get：归档的 Bot 也要显示名字，历史任务不能突然变成"未知 Bot"。
 */
export function toTaskDto(row: TaskRunRow, agentName: string | null, liveOutputBytes?: number): TaskSummary {
  return TaskSummary.parse({
    id: row.id,
    sessionId: row.sessionId,
    agentId: row.agentId,
    agentName,
    jobId: row.jobId,
    command: row.command,
    status: row.status,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    exitCode: row.exitCode,
    // 进行中的任务 output_bytes 只在结束时落库；列表要显示"已经产生了多少"时，
    // 从还活着的 JobService 快照补，避免一直显示 0。
    outputBytes: liveOutputBytes ?? row.outputBytes,
    // 续跑分档与链信息（M3 断点续跑）：界面据此决定按钮文案、以及"第几次重跑"。
    // 分档的判据只在 routes/resume.ts 定义一处，这里引用它，别让两处慢慢说岔。
    resumable: TASK_RESUMABLE,
    resumedFrom: row.resumedFrom,
    resumeCount: row.resumeCount,
  });
}

/**
 * 这一轮由谁来回答。发消息与重新生成共用这一份，免得两处各写一遍慢慢漂开。
 * 纯策略函数，不碰闭包：两个入口传入同一个会话与候选名单，结果必须一致。
 *
 * 顺序不能反：@ 点名最优先——用户明确点了谁，群策略不能压过去，点了谁就只有谁回。
 * 没点名时才看群策略：primary 只留主 Bot；all（默认）与升级前一样全员依次回。
 * mentioned 单独返回：策略过滤不是点名，不能拿"回话人数变少"反推出"用户点了名"，
 * 否则系统提示会告诉模型"用户点了你"，它会答出"你叫我了？"这种怪话。
 */
function chooseResponders(
  session: SessionRow,
  responders: AgentRow[],
  text: string,
): { responders: AgentRow[]; mentioned: boolean } {
  const mentionedIds = parseMentions(
    text,
    responders.map((a) => ({ id: a.id, name: a.name })),
  );
  if (mentionedIds.length > 0) {
    return {
      responders: responders.filter((a) => mentionedIds.includes(a.id)),
      mentioned: true,
    };
  }
  // 单聊只有一只，all / primary 结果相同；按群聊判才符合"每群一项设置"的语义
  if (session.replyPolicy === "primary" && responders.length > 1) {
    return {
      responders: responders.filter((a) => a.id === session.agentId),
      mentioned: false,
    };
  }
  return { responders, mentioned: false };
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
    turnPlans,
    defaultModel,
    model,
    modelCatalog,
    logger,
    jobs,
    tasks,
    usage,
    agents,
    personaVersions,
    avatars,
  } = options;

  /** 生图：没注入就是 null，设置与生图工具都按"没这东西"降级 */
  const image = options.image ?? null;
  /**
   * 生图结果的 blob（内容寻址，和头像同一个思路但分开一个目录）。
   *
   * 总是有一个实例：读接口只认 64 位 hex 的 id、只读文件，没有配置可讲；
   * 不注入生图时它读到的只是"目录里什么都没有"，回 404——这比"接口时有时无"好排查。
   */
  const imageBlobs = createBlobStore(join(options.dataDir, "blobs-images"));

  /**
   * 【仅测试】GET /v1/agents 还要失败几次。
   *
   * 放成闭包里的计数器而不是环境变量读一次：E2E 要的是"第一次失败、重试成功"，
   * 读一次环境变量就做不到第二次正常返回，那测出来的重试按钮也就没被验证过。
   */
  let agentsFailuresLeft = options.agentsFailures ?? 0;

  /** 记忆服务：没注入就是 null，下面每一处都按"没有记忆"降级，而不是假装有 */
  const memoryService = options.memory ?? null;

  /**
   * 文件历史引擎（B0）。
   *
   * 整个宿主一份：它只吃仓储，工作区根按调用传入（一个宿主一个工作区，但引擎不假设
   * 这件事，测试才好用两个临时目录验越界）。回合与撤销接口共用它，两条路的判定
   * 才不会各写一套。
   */
  const fileHistory = createFileHistory({ repo: options.fileSnapshots });

  /**
   * 公司策略：**现读**。
   *
   * 唯一要求是"策略变更 1 分钟内生效"，现读天然满足；文件只有几百字节，OS 缓存兜底。
   * 为它做一个带失效逻辑的缓存，最容易出现的 bug 正好是"改了不生效"。
   */
  const currentPolicy = (): AgentPolicy => readPolicy(options.dataDir, logger);

  /**
   * 这个 Bot 这次要用的系统提示。
   *
   * 记忆拼在人格**后面**：人格是"你是谁"，记忆是"你记得什么"——
   * 反过来写会让模型把自己记得的零散事实当成身份设定。
   *
   * 首跑、续跑、群聊补跑、断点续跑四条路都从这里拿，所以"哪一条路忘了带记忆"
   * 在结构上不可能发生（以前 systemPrompt 就是四条路各拼一次）。
   */
  function systemPromptFor(agent: AgentRow): string {
    const enabledSkills = options.skills === undefined
      ? []
      : scanSkills(options.homeDir ?? options.dataDir).filter(
          (skill) => skill.valid && skill.missingFile !== true && options.skills?.isEnabled(agent.id, skill.id),
        );
    const base = composeSystemPrompt(agent, options.systemPrompt, skillCatalogLines(enabledSkills));
    const remembered = memoryService?.forPrompt(agent.id, MEMORY_PROMPT_BUDGET) ?? "";
    return remembered === "" ? base : `${base}\n\n${remembered}`;
  }

  /**
   * 全局权限档位（宿主的硬上限）是**活的**。
   *
   * 它以前就是启动参数里的一枚常量：用户没有任何入口能改它，Bot 设置里选「完全」
   * 永远不生效，界面只能干看着说"选它不会生效"。现在设置里能改了，而"改完要重启才生效"
   * 在这个产品里等于一次谎——所以这里读的是进程内变量，不是启动快照：
   *   · 构造时先看 permission.json，没有/不可信才用启动参数（降级方向永远是更严）；
   *   · PUT /v1/settings/permission 写盘成功后当场刷新。
   * 下面每一处判定（每回合的 effectiveTier、断点续跑、任务重跑）读的都是它，
   * 所以"改完下一条消息就按新档执行"不需要重启（E2E 与单测各守一条）。
   */
  const configuredTier = readGlobalTier(options.dataDir);
  let globalTier: PermissionTier = configuredTier ?? options.tier;

  /**
   * 这个值从哪来：读到配置就是 config，退回启动参数才是 default。
   * 界面靠它说清"这是你设的"还是"这是它自己挑的"——两者都不算错，但用户有权知道。
   */
  let globalTierSource: "config" | "default" = configuredTier === null ? "default" : "config";

  /**
   * 人格为空时的保底设定。
   *
   * 有它和没它差很多：没有系统提示时模型会滑向"通用助手"的口吻，
   * 而这个产品的全部调性是"一个同事"，不是"一个更聪明的搜索框"。
   */
  const DEFAULT_PERSONA =
    "你是一个跑在用户自己电脑上的 AI 同事。说话直接、具体，少说客套话；不确定的事先说清楚不确定在哪。";

  /**
   * 工具轮旁白规则。
   *
   * 真机抓到模型在发起工具调用前先说一句「I'll read the file first.」，这句话被当成
   * 正文落库，最终回答就成了「I'll read the file first.counter.txt 原来是 41…」。
   * 落库那边有兜底（turn.ts 把这种旁白归到 reasoning），但"先别让它说"更省事：
   * 一句规则几乎零成本，也省掉一段用户要白读的思考过程。
   *
   * 规则写在系统提示的**最后一行**，而不是某个具体调用点：首跑、续跑、群聊补跑、
   * 断点续跑四条路都经过 composeSystemPrompt（systemPromptFor 是它外面唯一的一层），
   * 以前四条路各拼一次系统提示，漏一条就是这么漏出来的。
   */
  const TOOL_NARRATION_RULE =
    "调用工具之前不要输出预告或旁白（例如「我先读一下文件」）。需要说明就在工具执行之后一次性说明结果。";

  /**
   * 系统提示 = Bot 人格 + 全局规则。
   * 人格在前：模型对开头的身份设定更敏感；规则在后，作为底线覆盖人格里的小任性。
   */
  function composeSystemPrompt(agent: { name: string; persona: string } | null, base?: string, skillsText = ""): string {
    const persona = agent?.persona.trim() ?? "";
    const name = agent?.name ?? "HiBot";
    /**
     * 名字**任何时候都要出现**，包括人格为空时。
     *
     * 以前人格为空直接返回 DEFAULT_PERSONA，里面没有名字：单聊看不出问题，
     * 但群聊里每只 Bot 拿到的系统提示一字不差，模型根本不知道自己是谁，
     * 于是要么都自称同一个名字，要么替别人说话。人格是"性格"，名字是"身份"，
     * 后者不能由前者是否填写来决定。
     */
    const identity = persona === "" ? `你叫「${name}」。${DEFAULT_PERSONA}` : `你叫「${name}」。${persona}`;
    const composedParts = [identity, base ?? "", skillsText].filter((part) => part !== "");
    const composed = composedParts.join("\n\n");
    return `${composed}\n\n${TOOL_NARRATION_RULE}`;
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
   * 今天的用量（token 与估算美元）。
   *
   * 按**本地时区**切日：用户说的"今天"是他墙上的今天，不是 UTC 的。
   * 读失败按 0 处理——一个统计读不出来不该拦着人说话。
   */
  function todayUsageTotals(): { tokens: number; usd: number } {
    try {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const rows = usage.list({ from: start.getTime() });
      let tokens = 0;
      let usd = 0;
      for (const row of rows) {
        tokens += row.totalTokens;
        usd += estimateCost(row);
      }
      return { tokens, usd };
    } catch {
      return { tokens: 0, usd: 0 };
    }
  }

  /**
   * 鉴权中间件必须注册在**所有路由之前**。
   *
   * Hono 按注册顺序匹配：路由先注册、处理器跑完就返回，中间件根本没机会执行。
   * 之前这个中间件写在文件靠后处，于是"后面新加的路由"（任务步骤、预算、导出/导入）
   * 全部成了免鉴权接口——实测无令牌就能 `GET /v1/export`（整库数据）、
   * `PUT /v1/budget`（改花钱上限）。这不只是风格问题：宿主虽然只监听 127.0.0.1，
   * 但同机的任何程序都能读走整个库、改掉预算。
   *
   * 现在它就在这，位置本身就是约定：**新路由只能往下加，不能往它上面加**。
   */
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
    /**
     * 生图结果的读取同样豁免，理由一模一样：<img src> 带不了 Authorization 头。
     *
     * 敢免鉴权的前提也一样：id 是内容的 sha256（256 位，猜不出来），接口只读、
     * 只回 image/png，宿主只监听 127.0.0.1。生成/配置接口仍然要令牌。
     */
    if (c.req.method === "GET" && c.req.path.startsWith(`${API_PREFIX}/blobs/`)) return next();
    if (c.req.header("authorization") !== `Bearer ${token}`) {
      return c.json(makeProblem("UNAUTHORIZED", { detail: "缺少或错误的访问令牌。" }), 401);
    }
    return next();
  });

  /*
   * 新批次路由挂在这里，而不是继续往下面那个三千行的文件里堆。
   *
   * 预算与导出/导入各自一个模块：它们只吃仓储与配置，不需要 buildApp 里的
   * 回合级闭包（waiters / running / resuming），混进来只会让这个函数更长。
   * 挂载点先立好，实现由各自支线补在自己的文件里——这样并行时不会互相冲突。
   */
  // 长期记忆（《10-架构/03》§5）：读、改、看历史、回滚。
  // 挂在这条线之后 = 一定在鉴权之后（上面那个 use 已经 return 过 401）。
  if (memoryService !== null) {
    app.route("/", createMemoryRoutes({ memory: memoryService, agents }));
  }
  if (options.skills !== undefined) {
    app.route(
      "/",
      createSkillRoutes({
        homeDir: options.homeDir ?? options.dataDir,
        skills: options.skills,
        agents,
      }),
    );
  }
  // 撤销这一轮（B0）：读清单 + 回放。挂在鉴权之后，和其余路由一样
  app.route("/", createRunRoutes({ fileHistory, workspaceRoot: options.workspaceRoot }));
  /**
   * 公司策略（M4）：界面要能显示"哪些设置被管理员锁了"。
   *
   * 只读，且返回的就是 readPolicy 的原样——界面不该自己再算一遍"哪一项更严"，
   * 那会把判定逻辑复制成两份，某天只改了一边就会出现"界面说没限制、实际限制了"。
   */
  app.get(`${API_PREFIX}/policy`, (c) => c.json(currentPolicy()));
  // 任务的步骤与产物（HIB-068）：只读，数据由回合在工具调用结束时登记
  app.route("/", createTaskStepsRoutes({ tasks: options.tasks, logger, dataDir: options.dataDir }));
  app.route("/", createBudgetRoutes({ dataDir: options.dataDir, todayUsage: () => todayUsageTotals() }));
  // 自动更新的检查（M3 收尾）：只读配置 + 比版本，不下载也不安装
  app.route(
    "/",
    createUpdateRoutes({
      dataDir: options.dataDir,
      version,
      ...(options.applyUpdate === undefined ? {} : { applyUpdate: options.applyUpdate }),
    }),
  );
  app.route("/", createDiagnosticsRoutes({ dataDir: options.dataDir, version, startedAt, dbVersion: options.dbVersion ?? 0, searchMode: messages.searchMode() }));
  app.route(
    "/",
    createTransferRoutes({
      dataDir: options.dataDir,
      version,
      transfer: options.transfer,
      usage: options.usage,
      agents,
      imageBlobs,
      ...(memoryService === null ? {} : { memory: memoryService }),
    }),
  );

  /**
   * 发请求前的额度闸（M3「预算」）：三个数据源在这里接上，判定与文案在 budget.ts。
   *
   * 上限每次现读 budget.json（而不是启动时读一次）：用户在设置里调高之后点重试，
   * 就该按新上限走——让他重启应用才生效，等于把这个设置做成一次性开关。
   */
  const budgetGate = createBudgetGate({
    usage,
    today: todayUsageTotals,
    // 公司策略的预算上限在这里合进去：用户自己设的更松也没用，取更严的那个
    settings: () => tighterBudget(readBudgetSettings(options.dataDir), currentPolicy().budgetCap),
  });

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
   * 每个会话的恢复链：会话 id → 链尾 Promise。
   *
   * 同会话的断点续跑必须串行（见 recoverApprovedCheckpoints），
   * 而这个 map 就是"排队"这件事本身——不排队时第二条断点只会撞上 busy。
   */
  const sessionRecoveryChains = new Map<string, Promise<void>>();

  /**
   * 正在补跑群聊计划的会话：会话 id → 那一趟的 Promise。
   *
   * 两个入口（恢复链尾、续跑收尾）都从这里过，防止并发补跑；而且后来者拿到的是
   * **同一趟**的 Promise，可以 await 它——恢复链靠这一点确认"这一轮真补完了"，
   * 再去处理下一条断点，否则下一条会撞上刚被补跑占住的会话。
   */
  const planPumps = new Map<string, Promise<void>>();

  /**
   * 恢复逻辑（断点续跑、回合计划补跑、按会话排队）住在 recovery.ts，这里只接线。
   *
   * 上面四个 Map 仍由宿主创建并持有：生命周期归这里，串行与去重怎么算归恢复模块。
   * 传进去的其余几项都是本文件里的策略（模型选择、档位取严、系统提示、回合依赖），
   * 这样 recovery.ts 一个本文件的闭包变量都不用抓，单测能自己造一份依赖。
   */
  const recovery = createRecovery({
    journal,
    approvals,
    turnPlans,
    messages,
    sessions,
    agents,
    bus,
    logger,
    turnDeps,
    runAssistantTurn,
    resumeTurn,
    pickModel,
    findLiveSession,
    // 全局档位是**活的**（设置里改完当场生效）：这里传判定逻辑而不是值，
    // 恢复的每一次核对都按当下的档位算；没有 Bot 的旧断点也按它跑。
    tierFor: (agent) => {
      const base = agent === null ? globalTier : effectiveTier(globalTier, agent);
      // 公司的档位上限只能收紧：用户选"完全"、公司说"只读"，那就只能读
      return stricterTier(base, currentPolicy().tierCeiling);
    },
    systemPromptFor: (agent) => systemPromptFor(agent),
    running,
    resuming,
    sessionRecoveryChains,
    planPumps,
  });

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
      tasks,
      usage,
      compaction: {
        enabled: () => readContextSettings(options.dataDir).compactionEnabled,
        contextWindowTokens: 128_000,
        summarize: async (prompt, signal, sessionId) => {
          const configured = model.providers().providers
            .filter((provider) => provider.configured)
            .map((provider) => model.resolve({ providerId: provider.id, model: provider.model }))
            .filter((resolved): resolved is NonNullable<typeof resolved> => resolved !== null)
            .toSorted((a, b) => (priceFor(a.model).input + priceFor(a.model).output) - (priceFor(b.model).input + priceFor(b.model).output));
          // 测试/CLI 注入的 provider 是 buildApp 的强制替身，不能被本地配置抢走。
          const selected = options.provider !== undefined
            ? { provider: options.provider, model: options.defaultModel }
            : configured[0] ?? null;
          if (selected === null) throw new Error("没有可用的模型用于上下文摘要");
          let text = "";
          let inputTokens = 0;
          let outputTokens = 0;
          for await (const event of selected.provider.chat({
            model: selected.model,
            messages: [{ role: "user", content: prompt }],
            maxTokens: 1_500,
            signal,
          })) {
            if (event.type === "text_delta") text += event.text;
            else if (event.type === "usage") {
              inputTokens = event.inputTokens;
              outputTokens = event.outputTokens;
            } else if (event.type === "error") throw new Error(event.message);
          }
          if (inputTokens > 0 || outputTokens > 0) {
            try {
              usage.record({ sessionId, agentId: null, providerId: selected.provider.id, model: selected.model, promptTokens: inputTokens, completionTokens: outputTokens });
            } catch (error) {
              logger.warn("上下文摘要用量未能记录", { detail: error instanceof Error ? error.message : String(error) });
            }
          }
          return { model: selected.model, text };
        },
      },
      bus,
      workspaceRoot: options.workspaceRoot,
      tier,
      awaitApproval,
      budgetStatus: budgetGate,
      policy: currentPolicy,
      // 生图工具用的网关（另一个网关，不是对话那条）
      ...(image === null ? {} : { images: image }),
      // 记忆按 Bot 分：工具不知道"我是谁的记忆"，这里按这次调用的 agentId 绑一个给它
      ...(memoryService === null
        ? {}
        : {
            memory: (agentId: string | null) => (agentId === null ? null : bindMemory(memoryService, agentId)),
          }),
      ...(options.skills === undefined
        ? {}
        : {
            skills: (agentId: string | null): SkillToolHandle | null => {
              if (agentId === null) return null;
              const homeDir = options.homeDir ?? options.dataDir;
              const records = new Map(scanSkills(homeDir).map((record) => [record.id, record]));
              return {
                read: (name: string, path?: string): string => {
                  if (!options.skills?.isEnabled(agentId, name)) throw new Error("NOT_FOUND: 这个技能没有给这个 Bot 启用");
                  const record = records.get(name);
                  if (record === undefined || !record.valid || record.missingFile === true) {
                    throw new Error("NOT_FOUND: 找不到这个技能文件");
                  }
                  return readSkillBodyOrRef(join(homeDir, "skills", name), path);
                },
              };
            },
          }),
      // 文件历史（B0）：一轮改了哪些文件，以及能不能撤销。四条回合路径共用这一份
      fileHistory,
    };
  }

  /** 这个会话里还能回话的参与者：已归档/已删掉的 Bot 不在列表里，没法执行工具 */
  function liveResponders(sessionId: string): AgentRow[] {
    return sessions
      .participants(sessionId)
      .map((id) => agents.get(id))
      .filter((a): a is AgentRow => a !== null);
  }

  type ActiveSkill = { id: string; tools: readonly string[]; body: string; args: string };
  function skillForAgent(agent: AgentRow, text: string): ActiveSkill | null {
    if (options.skills === undefined) return null;
    const records = scanSkills(options.homeDir ?? options.dataDir);
    const enabled = new Set(
      records.filter((record) => record.valid && record.missingFile !== true && options.skills?.isEnabled(agent.id, record.id)).map((record) => record.id),
    );
    const invocation = parseSkillInvocation(text, enabled);
    if (invocation === null) return null;
    const record = records.find((item) => item.id === invocation.id && item.valid && item.missingFile !== true);
    if (record === undefined) return null;
    return { id: record.id, tools: record.tools, body: record.body, args: invocation.args };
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
    /**
     * 公司策略的模型白名单。
     *
     * 拦在这里而不是 provider 层：这一处是**所有**回复路径的共同入口（发消息、重试、
     * 群聊补跑都走它），拦一处等于全拦住了。而且用户看到的是一句人话，
     * 而不是请求发出去之后从网关回来的 400。
     */
    const policy = currentPolicy();
    const blocked = resolved.filter((p) => p.model !== null && !isModelAllowed(policy, p.model.model));
    if (blocked.length > 0) {
      const models = [...new Set(blocked.map((p) => p.model?.model ?? ""))].filter((m) => m !== "");
      return {
        detail: `这台机器的策略不允许用模型「${models.join("、")}」。让管理员把它加进白名单，或者到「设置」里换一个允许的模型。`,
      };
    }
    return {
      plans: resolved.flatMap((p) =>
        p.model === null ? [] : [{ agent: p.agent, provider: p.model.provider, model: p.model.model }],
      ),
    };
  }

  /**
   * 跑这一轮的回复。
   *
   * 三个调用方共用同一份：发消息、内联重试、重启后补跑。群聊参与者提示、打字指示、
   * "停止"拦截、并行上限，以及"成功/报错/中断都要灭灯"这些行为不能各写一份慢慢漂开。
   *
   * 单聊串行（只有一只 Bot，没有并行必要）；群聊按"波次"跑：第一波是用户唤醒的
   * 参与者，全部完成后才解析每个人回复第一行的 @，为被委派的同事再开一波。
   * 这样被委派者看得到交办它的那条回复，又看不到同一波其他人的半截输出。
   */
  async function runReplies(input: {
    sessionId: string;
    userText: string;
    responders: AgentRow[];
    plans: ReadonlyArray<{ agent: AgentRow; provider: LlmProvider; model: string }>;
    signal: AbortSignal;
    /**
     * 这一轮用户是否真的 @ 了人。
     *
     * 不能用 plans.length < responders.length 推断：群策略 primary 也会让回复人数变少，
     * 那不是点名。弄混了系统提示就会告诉模型"用户点你了"，它会答出莫名其妙的客套话。
     */
    mentioned?: boolean;
    /** 重新生成：上下文只截到被重试的那条用户消息，别把失败留下的半截回复喂回去 */
    historyUpToSeq?: number;
    /**
     * 触发这一轮的用户消息 id：群聊要用它落回合计划，重启恢复时据此读回原文。
     *
     * 发消息与重试都要传。重试没有"新"用户消息，但它确实指向一条已存在的用户消息
     * （路由里的 messageId），拿它落计划就能让"重试跑到一半进程被杀"也补得上——
     * 不落计划的话，剩下的参与者永远轮不到，用户只看到半场回复。
     */
    userMessageId?: string;
    /**
     * 这一轮是不是后台发起的（定时规则到点）。
     *
     * 只影响审批等多久：后台 12 小时、交互 1 小时（计划 A4）。不传按交互算——
     * 猜错的代价是"等待时间变短"，而人不在电脑前正是现在的毛病。
     */
    background?: boolean;
  }): Promise<string[]> {
    /**
     * 一次 runReplies 调用 = 一个 attempt。
     *
     * 用户对同一条消息重试/重新生成时会重新进这里，拿到新的 attemptId：
     * 旧 attempt 留下的委派计划也就不该再占这一轮的 2 次上限。
     */
    const attemptId = newId();
    const { sessionId, userText, responders, plans, signal } = input;
    const participantsForHistory = responders.map((a) => ({ id: a.id, name: a.name }));
    // 被点名时告诉模型"这轮只点了谁"：它看得见群里其他人，才可能说"让 X 来答"
    const mentionNote =
      input.mentioned === true
        ? `这一轮用户点名了：${plans.map((p) => p.agent.name).join("、")}，只有被点名的人回话。`
        : "";
    const isGroup = responders.length > 1;
    /**
     * 群聊提示。
     *
     * mentionNote 只给第一波：委派回合里"用户点名了谁"与这只 Bot 无关，
     * 把第一波的信息塞给它只会让它以为自己被点名。
     */
    const groupNote = (note: string): string =>
      isGroup
        ? `\n\n【群聊】这是一个群聊，参与者：${participantsForHistory.map((p) => p.name).join("、")}。你只代表自己说话，不要替别人回答，也不要替别人做决定；其他同事的发言在历史里以「名字：」开头。${DELEGATION_HINT}${note}`
        : "";

    /** 跑一只 Bot 的本轮回复。单聊、群聊、委派波共用同一份入参拼装。 */
    const runReply = async (
      plan: { agent: AgentRow; provider: LlmProvider; model: string },
      replyInput: {
        /** 这一回合"用户说的话"：委派回合用委派者那条回复的正文（工具意图判断要用它） */
        userText: string;
        /** 这一波开始前可取到的历史；不传 = 不限（单聊） */
        historyUpToSeq?: number;
        /** 委派回合的来源；普通回复不传 */
        delegation?: { byAgentId: string; byName: string; reason: string };
        /** 群聊点名说明（只给第一波） */
        mentionNote?: string;
      },
    ): Promise<{ assistantMessageId: string; text: string; seq: number }> => {
      const { agent, provider, model: modelName } = plan;
      // 只按当前波次的输入识别显式技能调用；委派回合不能继承首条
      // 用户消息的技能收窄，否则会跨回合减少工具集。
      const activeSkill = skillForAgent(agent, replyInput.userText);
      const expandedText = activeSkill === null ? replyInput.userText : composeSkillInvocation(activeSkill.body, activeSkill.args);
      const { assistantMessageId, failed } = await runAssistantTurn(turnDeps(effectiveTier(globalTier, agent)), {
        sessionId,
        authorAgentId: agent.id,
        authorName: agent.name,
        ...(isGroup ? { groupParticipants: participantsForHistory } : {}),
        userText: expandedText,
        ...(activeSkill === null ? {} : { activeSkill }),
        ...(options.skills === undefined ? {} : { enabledSkillIds: new Set(options.skills.listEnabled(agent.id)) }),
        provider,
        // Bot 自己的模型优先：同一个网关下，"便宜的 Bot"和"聪明的 Bot"可以并存
        model: modelName,
        // 走 systemPromptFor（= 人格 + 记忆），不是裸的 composeSystemPrompt：
        // 这一处曾经漏过，结果是"记忆只在断点续跑时才生效，正常发消息看不见"
        systemPrompt: `${systemPromptFor(agent)}${groupNote(replyInput.mentionNote ?? "")}`,
        ...(replyInput.historyUpToSeq !== undefined ? { historyUpToSeq: replyInput.historyUpToSeq } : {}),
        ...(replyInput.delegation === undefined ? {} : { delegation: replyInput.delegation }),
        background: input.background === true,
        // 这一轮的文件改动归到这个 attempt 名下：界面拿工具卡上的 runId 找它撤销。
        // 用户点重试会重新进 runReplies，拿到新 attempt——旧那一轮的改动仍然单独可撤。
        runId: attemptId,
        signal,
      });
      /**
       * 网关报错的参与者要把失败抛出去。
       *
       * 它在 turn.ts 里是"安静收尾"（不发 completed、不标完成），所以不抛的话
       * runInPool 看不到失败：群聊里一只挂了也回 200，用户以为都答完了；
       * 而失败的那只其实没答，界面只有一条红字，位置还对不上是谁。
       */
      if (failed) throw new Error(`「${agent.name}」这一轮没有拿到回复（网关报错）`);
      // 委派解析要读这条回复的正文与 seq：正文用来找下一棒的 @，
      // seq 用来给被委派者划上下文边界。库里存的就是最终文本。
      const stored = messages.get(assistantMessageId);
      return {
        assistantMessageId,
        text: stored?.parts.filter((part) => part.kind === "text").map((part) => part.content).join("") ?? "",
        seq: stored?.seq ?? 0,
      };
    };

    const assistantMessageIds: string[] = [];
    if (!isGroup) {
      // 单聊保持串行语义：只有一只 Bot，行为与以前完全一致；也不解析委派（没有同事可交）
      for (const plan of plans) {
        // 用户点了停止：已经在跑的那一轮会正常收尾，后面的不再开口
        if (signal.aborted) break;
        // 先亮"正在输入"再落 assistant 消息：顺序反过来的话，界面上会先冒出一个空气泡
        bus.emit({ type: "agent.typing", sessionId, agentId: plan.agent.id, active: true });
        try {
          const reply = await runReply(plan, { userText });
          assistantMessageIds.push(reply.assistantMessageId);
        } finally {
          // 成功、报错、用户停止都要灭灯：漏掉这条，那只 Bot 会永远显示在打字
          bus.emit({ type: "agent.typing", sessionId, agentId: plan.agent.id, active: false });
        }
      }
      return assistantMessageIds;
    }

    /** 一只回复的产物：正文与 seq 是下一波委派的依据 */
    interface WaveReply {
      plan: { agent: AgentRow; provider: LlmProvider; model: string };
      assistantMessageId: string;
      text: string;
      seq: number;
      depth: number;
    }
    /** 一波里的一个参与者 */
    interface WaveEntry {
      plan: { agent: AgentRow; provider: LlmProvider; model: string };
      /** 这一回合"用户说的话"：第一波是用户原文，委派波是委派者的回复正文 */
      userText: string;
      /** 这一波开始前可取到的历史：同波的人互相看不到半截输出 */
      historyUpToSeq: number;
      /** 委派回合的来源；第一波没有 */
      delegation?: { byAgentId: string; byName: string; reason: string };
      depth: number;
      /** 这只 Bot 的回合计划 id：第一波共享一份，委派波每人一条 */
      planId: string | null;
    }

    /**
     * 第一波：用户这一轮直接唤醒的参与者。
     *
     * 先落回合计划再开跑：进程在回复中途被杀时，重启靠它知道还剩谁没回。
     * 完成一只记一只，全部跑完才 done；有失败或被跳过就 failed——
     * 不无限重试，日志与错误要让人看见，而不是假装大家都答过了。
     */
    const planRow =
      input.userMessageId === undefined
        ? null
        : turnPlans.create({
            sessionId,
            userMessageId: input.userMessageId,
            attemptId,
            responderIds: plans.map((p) => p.agent.id),
          });
    const firstWaveReplies: WaveReply[] = [];
    const firstWaveFailures = await runInPool(
      plans,
      GROUP_REPLY_CONCURRENCY,
      signal,
      (plan) => bus.emit({ type: "agent.typing", sessionId, agentId: plan.agent.id, active: true }),
      async (plan) => {
        const reply = await runReply(plan, {
          userText,
          ...(input.historyUpToSeq !== undefined ? { historyUpToSeq: input.historyUpToSeq } : {}),
          ...(mentionNote === "" ? {} : { mentionNote }),
        });
        firstWaveReplies.push({ ...reply, plan, depth: 0 });
        assistantMessageIds.push(reply.assistantMessageId);
        // 完成一只记一只：重启恢复只补没记上的人
        if (planRow !== null) turnPlans.markCompleted(planRow.id, plan.agent.id);
      },
      (plan) => bus.emit({ type: "agent.typing", sessionId, agentId: plan.agent.id, active: false }),
    );
    if (planRow !== null) {
      const after = turnPlans.get(planRow.id);
      if (firstWaveFailures.length > 0) {
        turnPlans.markFailed(planRow.id);
        logger.error("群聊有参与者回复失败", {
          sessionId,
          planId: planRow.id,
          replies: assistantMessageIds.length,
          detail: firstWaveFailures.map((e) => (e instanceof Error ? e.message : String(e))).slice(0, 3),
        });
      } else if (after?.status === "running") {
        // 用户停止：没轮到的参与者不再补跑（用户明确不听了），落 failed 而不是永远 running
        turnPlans.markFailed(planRow.id);
        logger.info("群聊回合被中断，剩余参与者不再补跑", {
          sessionId,
          planId: planRow.id,
          completed: after.completedIds.length,
          total: after.responderIds.length,
        });
      }
    }
    // 一只失败也要让 HTTP 知道：部分成功不是成功，不能回 200 让用户以为都答完了
    if (firstWaveFailures.length > 0) throw firstWaveFailures[0];

    /**
     * 后续波次：只由委派产生。
     *
     * spoken 从第一波的所有人开始，每排一个委派就把目标加进去：
     * 同一个人在同一轮里只答一次，链式委派才有尽头。
     * 每次决策都从库里数委派数：内存计数在重启后归零，挡不住单轮 2 次的上限。
     */
    const spoken = new Set(plans.map((plan) => plan.agent.id));
    let previous = firstWaveReplies;
    let waveNo = 1;
    while (previous.length > 0 && !signal.aborted) {
      if (input.userMessageId === undefined) break;
      waveNo += 1;
      // 这一波开始前的会话最大 seq：委派者那条回复已经落库，同波的人还没开始写
      const waveHistoryUpToSeq = messages.latestSeq(sessionId);
      const wave: WaveEntry[] = [];
      for (const reply of previous) {
        const target = pickDelegation({
          text: reply.text,
          authorAgentId: reply.plan.agent.id,
          candidates: responders,
          spoken,
          delegatedCount: turnPlans.countDelegatedForAttempt(attemptId),
        });
        if (target === null) continue;
        // 用库里的当前状态再确认一次：这一轮跑的过程中同事可能已经被归档/移出群
        const targetAgent = agents.get(target.id);
        if (targetAgent === null) {
          logger.info("委派目标已经不在群里，跳过这次交接", { sessionId, agentId: target.id });
          continue;
        }
        const resolved = resolveReplyPlans([targetAgent], responders.length);
        if ("detail" in resolved) {
          // 不给用户回 409：这一轮已经在跑，委派目标没配模型只能记下来，不能把整轮炸掉
          logger.warn("委派目标没有可用模型，跳过这次交接", {
            sessionId,
            agentId: target.id,
            agentName: targetAgent.name,
            detail: resolved.detail,
          });
          continue;
        }
        const targetPlan = resolved.plans[0];
        if (targetPlan === undefined) continue;
        const delegatedRow = turnPlans.create({
          sessionId,
          userMessageId: input.userMessageId,
          attemptId,
          responderIds: [target.id],
          delegationDepth: reply.depth + 1,
          delegatedByAgentId: reply.plan.agent.id,
          delegationReason: target.reason,
          delegationSourceSeq: reply.seq,
        });
        spoken.add(target.id);
        wave.push({
          plan: targetPlan,
          userText: reply.text,
          historyUpToSeq: waveHistoryUpToSeq,
          delegation: {
            byAgentId: reply.plan.agent.id,
            byName: reply.plan.agent.name,
            reason: target.reason,
          },
          depth: reply.depth + 1,
          planId: delegatedRow.id,
        });
      }
      if (wave.length === 0) break;

      const waveReplies: WaveReply[] = [];
      const failures = await runInPool(
        wave,
        GROUP_REPLY_CONCURRENCY,
        signal,
        (entry) => bus.emit({ type: "agent.typing", sessionId, agentId: entry.plan.agent.id, active: true }),
        async (entry) => {
          try {
            const reply = await runReply(entry.plan, {
              userText: entry.userText,
              historyUpToSeq: entry.historyUpToSeq,
              ...(entry.delegation === undefined ? {} : { delegation: entry.delegation }),
            });
            waveReplies.push({ ...reply, plan: entry.plan, depth: entry.depth });
            assistantMessageIds.push(reply.assistantMessageId);
            if (entry.planId !== null) turnPlans.markCompleted(entry.planId, entry.plan.agent.id);
          } catch (error) {
            // 记清"第几波、哪只"：只写一个 planId 的话，用户问起来还得自己去库里反查
            logger.error("群聊委派回合失败", {
              sessionId,
              wave: waveNo,
              agentId: entry.plan.agent.id,
              agentName: entry.plan.agent.name,
              detail: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
        (entry) => bus.emit({ type: "agent.typing", sessionId, agentId: entry.plan.agent.id, active: false }),
      );
      if (failures.length > 0) {
        // 委派回合失败也是失败：不能留下"计划还在 running、下次重启偷偷再答一遍"的半场
        for (const entry of wave) {
          if (entry.planId !== null) turnPlans.markFailed(entry.planId);
        }
        throw failures[0];
      }
      if (signal.aborted) {
        for (const entry of wave) {
          if (entry.planId !== null) turnPlans.markFailed(entry.planId);
        }
        logger.info("群聊委派回合被中断，剩余委派不再补跑", {
          sessionId,
          wave: waveNo,
          completed: waveReplies.length,
          planned: wave.length,
        });
        break;
      }
      previous = waveReplies;
    }
    return assistantMessageIds;
  }

  app.get(`${API_PREFIX}/health`, (c) =>
    c.json(
      HealthResponse.parse({
        status: "ok",
        version,
        dbVersion: options.dbVersion ?? 0,
        uptimeMs: Date.now() - startedAt,
        protocolVersion: PROTOCOL_VERSION,
        // 报出来，免得"搜索为什么变卡了"要靠猜：没有 FTS5 的构建会退化成全表扫
        search: messages.searchMode(),
      }),
    ),
  );

  /**
   * 群聊摘要（M3）：读/生成各一个接口。
   *
   * **必须挂在上面那段鉴权中间件之后**。Hono 按注册顺序跑处理函数：先把路由挂上、
   * 再 `use('/v1/*')`，那个处理器会先跑完并直接返回，中间件根本没机会拦——
   * 实测就是这么个结果（无令牌请求拿到 200）。摘要接口会花用户的模型额度，
   * 敞开在 127.0.0.1 上等于同一个局域网里谁都能替他把钱花了。
   *
   * 生成不挂在发消息那条链路上：摘要失败绝不能影响对话。
   */
  if (options.groupSummaries) {
    app.route(
      "/",
      createGroupSummaryRoutes({
        sessions,
        messages,
        agents,
        summaries: options.groupSummaries,
        pickModel,
      }),
    );
  }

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

  /**
   * 生图结果。免鉴权（理由见上面那条中间件豁免），Content-Type 固定 image/png，
   * 缓存一年且 immutable：内容寻址意味着同一个 id 的内容永远不会变。
   *
   * 「不命中就 404」而不是 401/500：这张图可能被清理过，界面据 404 换成占位图，
   * 而不是弹一条"访问令牌不对"——那会把一个过期链接错报成配置问题。
   */
  app.get(`${API_PREFIX}/blobs/:id`, (c) => {
    const bytes = imageBlobs.get(c.req.param("id"));
    if (bytes === null) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这张图。" }), 404);
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  });

  /**
   * 图占了多少盘。只统计 `<64hex>.png`——目录里的 .tmp 残片不算，免得用户
   * 看到一个自己清不掉的数字。
   */
  app.get(`${API_PREFIX}/images/storage`, (c) => c.json(imageBlobs.stats()));

  /**
   * 清理**没有被任何消息引用**的图。
   *
   * 判定只认消息里的 attachment 片段（见 image-refs.ts）：引用中的一张都不动，
   * 宁可盘上多留几张，也不要让某条历史消息里的图变成裂的。
   * 刚落盘的图有 1 小时宽限期（流水线里"先落 blob、后写片段"那几十毫秒看起来像孤儿）。
   */
  app.post(`${API_PREFIX}/images/prune`, (c) => {
    const referenced = referencedBlobIds(messages.listAttachmentContents());
    return c.json(imageBlobs.prune(referenced));
  });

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

  app.get(`${API_PREFIX}/agents`, (c) => {
    // 测试专用的失败注入：只影响前 N 次，重试就能成功——这正是"重试入口有没有用"的前提
    if (agentsFailuresLeft > 0) {
      agentsFailuresLeft -= 1;
      return c.json(makeProblem("INTERNAL", { detail: "测试注入的失败：读不到 Bot 列表。" }), 500);
    }
    return c.json({ agents: summarizeAgents(agents.list()) });
  });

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
   *
   * **为什么这里不动 grants**：授权是「用户批准了这个工具配这组参数」
   * （fingerprint 只吃 toolName + 规范化后的参数，见 @hibot/tools 的 fingerprint.ts），
   * 与哪只 Bot 无关，也不存在「属于这只 Bot 的授权」这个集合，所以无从删起。
   * 要按 Bot 撤销，得先给 grants 加归属字段——那是改授权语义（用户的许可是针对动作，
   * 不是某只 Bot 的财产），不在这条里做。归档真正要收口的是「它的会话还能不能被读」，
   * 见 GET /v1/sessions/:id/messages 里的 AGENT_ARCHIVED。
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
   * 改会话：标题、群聊回复策略，可只改一项也可一起改。
   *
   * 两项都只写自己那一列、都不动 updated_at（语义同 store 的 rename/setReplyPolicy）：
   * 改名或改设置不等于刚聊过，不能把旧对话顶到列表最前面。
   */
  app.patch(`${API_PREFIX}/sessions/:id`, async (c) => {
    const id = c.req.param("id");
    const parsed = UpdateSessionInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "至少要改一项：标题 1-100 个字，回复策略只能是 all 或 primary。",
          context: { issues: parsed.error.issues },
        }),
        400,
      );
    }

    if (!findLiveSession(id)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    if (parsed.data.title !== undefined) sessions.rename(id, parsed.data.title);
    if (parsed.data.replyPolicy !== undefined) sessions.setReplyPolicy(id, parsed.data.replyPolicy);

    // 两列都可能刚改过，必须重读：拿改前那份拼 DTO 会返回旧标题/旧策略
    const updated = sessions.get(id);
    if (updated === null) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在，它可能已经被删了。" }), 404);
    }
    return c.json({ session: toSessionDto(updated) });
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

    const scope = SearchScope.safeParse(c.req.query("scope") ?? "messages");
    if (!scope.success) return c.json(makeProblem("VALIDATION_FAILED", { detail: "搜索范围不合法。" }), 400);
    const hits = scope.data === "titles" ? [] : messages.search({ agentId, query: q, limit });
    const titleHits = scope.data === "messages" ? undefined : sessions.searchTitles(agentId, q, limit);
    return c.json(SearchResponseWithTitles.parse({ hits, ...(titleHits === undefined ? {} : { sessions: titleHits }) }));
  });

  /**
   * 历史消息分页。
   *
   * before 只接受正整数：负数/0/小数会让 SQL 条件变成"取全部"或"取空"，
   * 客户端本以为在翻页，实际拿到的是另一段。非法值统一 400，别静默纠正。
   * limit 仍是"钳"而不是报错：界面传大值时少给几条无害，传坏值退回默认页。
   */
  app.get(`${API_PREFIX}/sessions/:id/messages`, (c) => {
    const id = c.req.param("id");
    if (!findLiveSession(id)) {
      return c.json(makeProblem("NOT_FOUND", { detail: "会话不存在。" }), 404);
    }
    /**
     * 归档的 Bot 名下没有"能直接读的历史"（A3）。
     *
     * 判据是「这个会话里还有没有一个没归档的参与者」，不是「主 Bot 归档了没有」：
     * 群聊里归档其中一只，别的参与者还在，那段历史仍然是他们的对话，不该被连坐锁死。
     * 一个都不剩时才 403——恢复之后同一个请求立刻恢复 200，所以这里不能靠删数据，
     * 也不给"绕过参数"：需要看历史就先恢复（授权同理，恢复 Bot 不等于恢复权限）。
     */
    if (liveResponders(id).length === 0) {
      return c.json(
        makeProblem("AGENT_ARCHIVED", { detail: "这个会话里的同事都已归档。先恢复它们，再读这段对话。" }),
        403,
      );
    }

    const rawBefore = c.req.query("before");
    let beforeSeq: number | undefined;
    if (rawBefore !== undefined) {
      // 用字符串正则而不是 Number()：Number("1e3")、Number(" 1 ") 都会通过，
      // 但查询串里那不是用户以为的 seq，宽松解析等于替客户端猜意图。
      const parsed = Number(rawBefore);
      if (!/^[1-9]\d*$/u.test(rawBefore) || !Number.isSafeInteger(parsed)) {
        return c.json(makeProblem("VALIDATION_FAILED", { detail: "before 必须是正整数。" }), 400);
      }
      beforeSeq = parsed;
    }

    // ?limit=abc 会得到 NaN；SQLite 把 NaN 绑成 NULL，LIMIT NULL 等于不限量
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;

    const page = messages.listBySessionPage(id, {
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      limit,
    });
    return c.json(
      SessionMessagesResponse.parse({
        // 库里只存了"谁委派的"（id + 原因），DTO 要的是带名字的对象：
        // 名字按**现在**的名字解析，Bot 改过名之后历史卡片也应该跟着显示新名字。
        // 已经归档的用 getAny 也查得到，查不到才退回一个中性称呼。
        messages: page.messages.map((message) => ({
          ...message,
          delegation:
            message.delegatedByAgentId === null
              ? null
              : {
                  byAgentId: message.delegatedByAgentId,
                  byName: agents.getAny(message.delegatedByAgentId)?.name ?? "某位同事",
                  reason: message.delegationReason ?? "",
                },
        })),
        hasMore: page.hasMore,
        oldestSeq: page.messages[0]?.seq ?? null,
      }),
    );
  });

  /**
   * 导出的完整历史：按 beforeSeq 一页页往前翻，直到没有更早的。
   *
   * 旧实现是 `messages.listBySession(id, EXPORT_MAX_MESSAGES)`——那个接口取的是
   * **最近** N 条，更早的消息无声消失，而导出的文件看起来和完整版一模一样。
   * 数据都在库里，没有理由截断；上限只防几十万条一口气进内存。
   * 真撞上上限时返回一句说明，由 renderExport 写在 Markdown 顶部，绝不静默丢历史。
   */
  function collectExportHistory(sessionId: string): {
    messages: Array<MessageRow & { parts: PartRow[] }>;
    truncatedNote?: string;
  } {
    // 从最新往前翻，攒够了再反转：分页游标只往"更早"走，一次拿到全部做不到
    const collected: Array<MessageRow & { parts: PartRow[] }> = [];
    let beforeSeq: number | undefined;
    let hasMore = true;
    while (hasMore && collected.length < EXPORT_MAX_MESSAGES) {
      const page = messages.listBySessionPage(sessionId, {
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        limit: EXPORT_PAGE_SIZE,
      });
      // 页内是升序，但整批是从后往前攒的，最后统一反转一次
      collected.push(...page.messages);
      hasMore = page.hasMore;
      const oldest = page.messages[0]?.seq;
      // 没有更早的了，或者这一页是空的（游标不动会死循环）
      if (oldest === undefined) break;
      beforeSeq = oldest;
    }
    const truncated = hasMore || collected.length > EXPORT_MAX_MESSAGES;
    const kept = collected.slice(-EXPORT_MAX_MESSAGES);
    return {
      messages: kept.toReversed(),
      ...(truncated
        ? { truncatedNote: `这个会话太长了，只导出了最近 ${EXPORT_MAX_MESSAGES} 条消息。` }
        : {}),
    };
  }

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
      ...collectExportHistory(id),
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
  app.put(`${API_PREFIX}/sessions/:sessionId/parts/:partId/compaction`, async (c) => {
    const parsed = UpdateCompactionRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "摘要不能为空，且最多 8 KiB（UTF-8）。" }), 400);
    }
    const { sessionId, partId } = c.req.param();
    const part = findLiveSession(sessionId) === null ? null : messages.getPartBySession(sessionId, partId);
    if (part === null) {
      return c.json(makeProblem("NOT_FOUND", { detail: "这个会话里找不到该片段。" }), 404);
    }
    if (liveResponders(sessionId).length === 0) {
      return c.json(makeProblem("AGENT_ARCHIVED", { detail: "这个会话里的同事都已归档。" }), 403);
    }
    const payload = part.kind === "compaction" ? parseCompactionPayload(part.content) : null;
    if (payload === null) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "该片段没有可编辑的摘要。" }), 400);
    }
    const updated = { ...payload, summary: parsed.data.summary, edited: true, editedAt: Date.now() };
    const content = JSON.stringify(updated);
    if (!messages.setCompactionContent(part.id, part.content, content)) {
      return c.json(makeProblem("CONFLICT", { detail: "摘要已更新，请刷新后重试。" }), 409);
    }
    bus.emit({ type: "message.part.updated", sessionId, messageId: part.messageId, partId, kind: "compaction", content });
    return c.json(updated);
  });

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
     * 这一轮谁回：@ 点名优先，没点名按群策略（chooseResponders 里说清楚了）。
     *
     * "@" 打错一个名字时全员沉默，比全员回答更让人困惑——所以没点中任何人时按策略回，
     * 不按"看起来像点名"猜。解析规则（全角/半角、长名优先）在 mentions.ts，纯函数可单测。
     */
    const chosen = chooseResponders(session, responders, parsed.data.text);
    const active = chosen.responders;
    // 策略是 primary 但主 Bot 已被归档时，选择结果会是空：不能装作"已经回复过了"
    if (active.length === 0) return c.json(noRespondersProblem(), 409);

    // 先全部解析成功再落用户消息：否则中途发现第二只 Bot 的网关没配，第一只已经回了半场，
    // 用户看到的是"群里只有一个人在"——那是假象，不是产品行为。
    const planned = resolveReplyPlans(active, responders.length);
    if ("detail" in planned) {
      return c.json(makeProblem("MODEL_NOT_CONFIGURED", { detail: planned.detail }), 409);
    }
    const plans = planned.plans;

    // 用户消息只落一条，但群聊中各 Bot 的技能授权可能不同。快照记录
    // 该条消息实际命中的技能正文；historyContent 会再按每个 Bot 的
    // activeSkill 做授权过滤，未启用的 Bot 仍只看到原文。
    const skillInvocations = plans
      .map((plan) => ({ agentId: plan.agent.id, skill: skillForAgent(plan.agent, parsed.data.text) }))
      .filter((entry): entry is { agentId: string; skill: ActiveSkill } => entry.skill !== null);
    const invocationSnapshot = skillInvocations[0]?.skill;
    const skillAgentIds = invocationSnapshot === undefined
      ? []
      : skillInvocations.filter((entry) => entry.skill.id === invocationSnapshot.id).map((entry) => entry.agentId);

    logger.info("回合开始", {
      sessionId,
      models: plans.map((p) => p.model),
      responders: plans.length,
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
      const userMessage = appendUserMessage(
        { sessions, messages, bus },
        {
          sessionId,
          text: parsed.data.text,
          clientMessageId: parsed.data.clientMessageId,
          ...(invocationSnapshot === undefined
            ? {}
            : { skillId: invocationSnapshot.id, skillBody: invocationSnapshot.body, skillAgentIds }),
        },
      );

      const assistantMessageIds = await runReplies({
        sessionId,
        userText: parsed.data.text,
        responders,
        plans,
        signal: controller.signal,
        mentioned: chosen.mentioned,
        // 群聊并发：历史只到本轮用户消息为止，绝不读同事正在写的半截回复
        ...(responders.length > 1 ? { historyUpToSeq: userMessage.seq } : {}),
        // 群聊要落回合计划：进程中途被杀时，重启靠它知道还剩谁没回
        userMessageId: userMessage.id,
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
      recovery.recoverApprovedCheckpoints(sessionId);
    }
  });

  /*
   * 定时规则（PRD E7）：到点新建会话、发那句话、跑一轮。
   *
   * 起一轮用的就是上面的 runReplies——与手动发消息完全同一条链路（网关选择、
   * 公司策略、群聊语义、"停止"按钮全都在那儿）。在这里另写一份回合逻辑，
   * 第一次改协议就会跟主链路漂开，而"定时跑出来的回复"和"手动发出的回复"本来该是一回事。
   *
   * 挂在这个位置而不是路由区开头：这里用到的 running / runReplies 那时还没定义（TDZ）。
   */
  options.onRuleScheduler?.(
    mountRules(app, {
      repo: options.rules ?? null,
      agents,
      sessions,
      messages,
      bus,
      logger,
      running,
      resolvePlans: resolveReplyPlans,
      runReplies,
    }),
  );

  // ── 任务中心（HIB-066/067） ─────────────────────────────────
  // 任务中心与 /v1/jobs 的区别：jobs 是"这台机器上现在有哪些进程"（内存），
  // tasks 是"用户让 Bot 干过哪些后台活"（落库、跨重启）。任务列表按
  // active（进行中）/ done（所有终态）分组；老接口保留，供旧客户端与排障使用。

  /**
   * 任务列表。status 缺省为 all：面板一次拿全量，前端分组。
   * 非法 status 返回 400：悄悄当成 all 会让"进行中"页签混进已完成任务。
   */
  app.get(`${API_PREFIX}/tasks`, (c) => {
    const status = c.req.query("status") ?? "all";
    if (status !== "active" && status !== "done" && status !== "all") {
      return c.json(
        makeProblem("VALIDATION_FAILED", { detail: "status 只能是 active、done 或 all。" }),
        400,
      );
    }
    const rawLimit = Number(c.req.query("limit") ?? TASK_LIST_DEFAULT_LIMIT);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), TASK_LIST_MAX_LIMIT)
      : TASK_LIST_DEFAULT_LIMIT;

    const rows = tasks.list(status, limit);
    return c.json(
      TaskList.parse({
        tasks: rows.map((row) =>
          toTaskDto(
            row,
            row.agentId === null ? null : (agents.getAny(row.agentId)?.name ?? null),
            jobs.get(row.jobId)?.outputBytes,
          ),
        ),
      }),
    );
  });

  /** 单条任务详情。时间线（创建/开始/结束）与退出码都在这里 */
  app.get(`${API_PREFIX}/tasks/:id`, (c) => {
    const row = tasks.get(c.req.param("id"));
    if (!row) {
      return c.json(makeProblem("NOT_FOUND", { detail: TASK_NOT_FOUND_DETAIL }), 404);
    }
    return c.json({
      task: toTaskDto(
        row,
        row.agentId === null ? null : (agents.getAny(row.agentId)?.name ?? null),
        jobs.get(row.jobId)?.outputBytes,
      ),
    });
  });

  /**
   * 任务输出（增量）。
   *
   * 活 job 走 JobService 的缓冲，offset 语义与 /v1/jobs/:id 一致；
   * 已结束且不在内存里（重启或已淘汰）时明确返回 lost note，而不是假装空输出。
   */
  app.get(`${API_PREFIX}/tasks/:id/output`, (c) => {
    const row = tasks.get(c.req.param("id"));
    if (!row) {
      return c.json(makeProblem("NOT_FOUND", { detail: TASK_NOT_FOUND_DETAIL }), 404);
    }
    const snapshot = jobs.get(row.jobId);
    if (snapshot === null) {
      return c.json(
        TaskOutput.parse({
          output: "",
          nextOffset: 0,
          finished: true,
          note: TASK_OUTPUT_LOST_NOTE,
        }),
      );
    }

    const rawOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(rawOffset)
      ? Math.min(Math.max(Math.trunc(rawOffset), 0), snapshot.outputChars)
      : 0;
    const read = jobs.read(row.jobId, offset);
    if (read === null) {
      // get 与 read 之间刚好被淘汰：同样按"读不到了"处理，不返回半个对象
      return c.json(
        TaskOutput.parse({ output: "", nextOffset: 0, finished: true, note: TASK_OUTPUT_LOST_NOTE }),
      );
    }
    return c.json(
      TaskOutput.parse({
        output: read.chunk,
        nextOffset: read.nextOffset,
        finished: read.snapshot.status !== "running",
        truncated: read.snapshot.truncated,
      }),
    );
  });

  /**
   * 停止任务。幂等：已结束或未知 job 返回 stopped=false，不当错误。
   * 任务行本身由 JobService 的终态回调改成 killed；这里不抢着写，
   * 否则"喊了停但进程还没死"会被记成已经停好。
   */
  app.post(`${API_PREFIX}/tasks/:id/stop`, (c) => {
    const row = tasks.get(c.req.param("id"));
    if (!row) {
      return c.json(makeProblem("NOT_FOUND", { detail: TASK_NOT_FOUND_DETAIL }), 404);
    }
    if (row.status !== "running") {
      return c.json(StopTaskResult.parse({ stopped: false }));
    }
    return c.json(StopTaskResult.parse({ stopped: jobs.kill(row.jobId) }));
  });

  /**
   * 续跑一条被宿主重启打断的任务（M3）。
   *
   * 挂在这里而不是文件顶部的"新批次"挂载点：那几处在鉴权中间件之前，
   * 挂上去等于把这个会起进程的接口放成免鉴权。
   */
  app.route(
    "/",
    createResumeRoutes({
      tasks,
      jobs,
      agents,
      workspaceRoot: options.workspaceRoot,
      toTaskDto,
      // 传读取器而不是值：档位现在能当场改，只读守卫要按"点下按钮那一刻"的档位判
      tier: () => globalTier,
      logger,
    }),
  );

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
    const session = findLiveSession(sessionId);
    if (!session) {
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
    const userText = message.parts
      .filter((part) => part.kind === "text")
      .map((part) => part.content)
      .join("");
    if (userText.trim() === "") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "这条消息没有可重试的文本。" }), 400);
    }

    /**
     * 判据是"该回的人是不是都回完了"，不是"有没有人回过"。
     *
     * 群聊里一条用户消息要唤醒多只 Bot：一只答完、两只失败时，用布尔判会得到
     * "已经有回复了"，用户就只能看着半场回复，没有任何入口让剩下的人重来。
     * 单聊的 responders 只有一只，两种判据等价。
     *
     * "该回的人"必须按回复策略与点名算：primary 的群只该有主 Bot 一条回复，
     * 拿全员人数比会永远差一个，重试按钮一直亮着，点下去再让主 Bot 答一遍。
     */
    const responders = liveResponders(sessionId);
    if (responders.length === 0) return c.json(noRespondersProblem(), 409);
    const choice = chooseResponders(session, responders, userText);
    const completedReplies = messages.countCompletedAssistantAfter(sessionId, message.seq);
    if (choice.responders.length > 0 && completedReplies >= choice.responders.length) {
      return c.json(
        makeProblem("CONFLICT", { detail: "这条消息已经有回复了，不用重新生成。" }),
        409,
      );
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

    // 重放原来的点名与群策略：原话里 @ 了谁，这次还是只让谁回
    if (choice.responders.length === 0) return c.json(noRespondersProblem(), 409);
    const planned = resolveReplyPlans(choice.responders, responders.length);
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
        mentioned: choice.mentioned,
        historyUpToSeq: message.seq,
        // 重试也要落回合计划：跑到一半进程被杀时，重启靠它补上没轮到的参与者。
        // 用户消息就是被重试的这条，恢复时按它的 id 读回原文，不需要再落一遍。
        userMessageId: message.id,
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
      recovery.recoverApprovedCheckpoints(sessionId);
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

  // ── 用量与花费（M3「可靠」） ─────────────────────────────────
  // 数据源只有一个：网关自己在流末尾回的 usage（已经落在 usage_events 里）。
  // 钱是**折算**出来的，不是账单，所以响应里恒带 estimated: true，界面上也必须写「估算」。

  /**
   * 这一版之前落库的用量，provider_id 全都是这个字面量（那时 provider 实例的 id 是写死的）。
   *
   * 它们不是"某个被删掉的网关"：那会儿压根没区分过是哪一家，拆不开也不该拆。
   * 界面上要跟"网关被删了"分开说，否则用户会去找一个根本不存在的丢失网关。
   */
  const LEGACY_PROVIDER_ID = "gateway";

  /**
   * 用量汇总。设置里的三个口径（今天 / 近 7 天 / 全部）与任务详情都走这一个接口：
   * - from / to：epoch ms，缺省不限；写坏了返回 400 而不是当成 0（悄悄从 1970 算起，
   *   用户看到的是一个既不是今天也不是全部的怪数字）；
   * - groupBy：day（按本地日期）、agent（按 Bot）或 provider（按网关），缺省 day；
   * - taskId：只看这个后台任务名下的用量（任务详情里那一行"本任务 ≈ N tokens"）。
   *
   * 「按网关」不另开一条路由：鉴权中间件挂在最前面，多一条路由就多一次"挂错位置"
   * 的机会（那正是上一轮刚修掉的漏洞）。参数分流也不加第二个请求——界面打开设置
   * 时拉的那一次里，byProvider 就已经跟着回来了。
   *
   * 没有数据返回 0 与空数组，不是 404：新装的应用本来就没有用量，
   * 404 只会让界面去分辨"没量"和"接口挂了"——那两件事用户都做不了什么。
   */
  app.get(`${API_PREFIX}/usage`, (c) => {
    const groupBy = c.req.query("groupBy") ?? "day";
    if (groupBy !== "day" && groupBy !== "agent" && groupBy !== "provider") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "groupBy 只能是 day、agent 或 provider。" }), 400);
    }
    const from = parseEpochQuery(c.req.query("from"));
    const to = parseEpochQuery(c.req.query("to"));
    if (from === "bad" || to === "bad") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "from / to 必须是毫秒时间戳。" }), 400);
    }

    const taskId = c.req.query("taskId");
    const byTask = taskId !== undefined && taskId !== "";
    const range = { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
    const rows = byTask ? usage.listByTask(taskId) : usage.list(range);

    // 网关拆分走同一条过滤：两张表对不上（一张是全部、一张是今天）会比没有这张表更糟
    const providerRows = byTask ? usage.groupByProvider({ taskId }) : usage.groupByProvider(range);

    const summary = summarizeUsage(rows, {
      // 网关分组的合计直接用下面那份 byProvider 镜像出来（同一批行、同一个口径）；
      // 这里只借 agent 通道拿 total——total 与怎么分组无关，不用再算第三遍
      groupBy: groupBy === "provider" ? "agent" : groupBy,
      // Bot 名只有宿主知道，纯函数不碰仓储
      labelOf: (agentId) =>
        agentId === null ? "未知来源" : (agents.getAny(agentId)?.name ?? "已归档的 Bot"),
    });

    // 网关名只有宿主知道（配置在 model-runtime 里）。被删掉的网关给一句人话，
    // 不甩一串 uuid——用户对不上那是谁
    const providerNames = new Map(model.providers().providers.map((p) => [p.id, p.name]));
    const byProvider = summarizeByProvider(providerRows, {
      nameOf: (providerId) => {
        if (providerId === null) return UNKNOWN_PROVIDER_LABEL;
        // 升级前的旧账：不是被删了，是那会儿还没区分（见 LEGACY_PROVIDER_ID）
        if (providerId === LEGACY_PROVIDER_ID) return "升级前未区分";
        return providerNames.get(providerId) ?? "已删除的网关";
      },
    });

    return c.json(
      UsageResponse.parse({
        total: summary.total,
        groups:
          groupBy === "provider"
            ? byProvider.map((g) => ({
                key: g.providerId ?? "unknown",
                label: g.providerName,
                promptTokens: g.promptTokens,
                completionTokens: g.completionTokens,
                totalTokens: g.totalTokens,
                costUsd: g.costUsd,
              }))
            : summary.groups,
        groupBy,
        byProvider,
        currency: "USD",
        estimated: true,
      }),
    );
  });

  /**
   * 权限档位现状：宿主的全局档位，以及因此得到的「上限」。
   *
   * 为什么单独给这个接口：Bot 设置里能选「完全」，但生效档位取「全局」与「Bot」中更严的那个
   * （effectiveTier），默认全局就是「工作区」——用户选了「完全」照样被拦，而界面一个字都不提。
   * 表单要能说出"选它不会生效，上限是工作区"，就得先能问到这里。
   *
   * 说清"改不动"还不够——那等于承认这台机器上没有出口。所以紧跟着一条 PUT：
   * 设置 → 权限 里能改这个档位，改完整只 Bot 的上限跟着变（下一节）。
   *
   * 不塞进 GET /v1/agents：那是 Bot 自己的字段，而这是宿主的策略，两者混在一起以后
   * "这只 Bot 能干什么"就没法在一处读出来了。
   */
  app.get(`${API_PREFIX}/settings/context`, (c) => c.json(readContextSettings(options.dataDir)));

  app.put(`${API_PREFIX}/settings/context`, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const record: { compactionEnabled?: unknown; artifactRetentionDays?: unknown } | null =
      typeof body === "object" && body !== null && !Array.isArray(body) ? body : null;
    const days = record?.["artifactRetentionDays"];
    if (
      record === null || typeof record["compactionEnabled"] !== "boolean" ||
      (days !== undefined && (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650))
    ) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "compactionEnabled 或 artifactRetentionDays 格式不合法。" }), 400);
    }
    try {
      return c.json(writeContextSettings(options.dataDir, {
        compactionEnabled: record["compactionEnabled"],
        artifactRetentionDays: typeof days === "number" ? days : readContextSettings(options.dataDir).artifactRetentionDays,
      }));
    } catch (error) {
      logger.warn("上下文压缩设置未能保存", { detail: error instanceof Error ? error.message : String(error) });
      return c.json(makeProblem("INTERNAL", { detail: "设置未能保存。" }), 500);
    }
  });

  app.get(`${API_PREFIX}/settings/permission`, (c) =>
    // global 与 ceiling 今天恒等（全局档位就是硬上限）；分开返回是因为语义不同：
    // 前者是"宿主配的档"，后者是"Bot 实际能到哪"，界面只该读后者。
    // source 让设置里能说清"这是你设的"还是"这是默认的"——只说值不说来源，
    // 用户改回去之后分不清自己到底改成功了没有
    c.json({
      global: globalTier,
      ceiling: globalTier,
      source: globalTierSource,
    } satisfies PermissionSettings),
  );

  /**
   * 改全局档位（设置 → 权限）。写完**当场生效**，不需要重启。
   *
   * 顺序不能反：先写盘、写成功才改内存。反过来在"磁盘满了 / 目录只读"这类情况下
   * 会出现"界面说已生效、重启后打回原样"——而用户刚刚为了放宽权限读了一整屏代价，
   * 那句"已生效"就变成了最坏的一种谎。
   */
  app.put(`${API_PREFIX}/settings/permission`, async (c) => {
    const parsed = SavePermissionInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      // 枚举外的值一步都不许进 permission.json：坏值虽然会被"退回默认档"兜住，
      // 但那意味着用户设的东西无声消失，比当场 400 差得多
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: "档位只能是 readonly（只读）、workspace（工作区）或 full（完全）。",
        }),
        400,
      );
    }
    const next = parsed.data.global;
    try {
      writeGlobalTier(options.dataDir, next);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("全局档位没能写进 permission.json，保持原档", { tier: next, detail });
      return c.json(
        makeProblem("INTERNAL", { detail: "没能保存这个档位（写不进数据目录），权限没有变化。" }),
        500,
      );
    }
    globalTier = next;
    globalTierSource = "config";
    logger.info("全局权限档位已修改", { tier: next });
    return c.json({
      global: globalTier,
      ceiling: globalTier,
      source: globalTierSource,
    } satisfies PermissionSettings);
  });

  // ── 生图（设置 → 生图）────────────────────────────────────
  // 生图走**另一个**网关：对话网关没有 /images/generations，这个网关的模型也不能聊天。
  // 两个接口同样只有 keyTail：明文密钥一步都不出宿主进程。

  if (image !== null) {
    app.get(`${API_PREFIX}/settings/image`, (c) => c.json(image.settings()));

    /**
     * 保存生图配置。
     *
     * apiKey 省略 = 不改密钥（改地址/模型/尺寸时不该逼用户把 Key 再输一遍）。
     * 空串与纯空白由 protocol 挡住 → 400：那几乎总是"聚焦后没填就提交"，
     * 当成"不改"会让用户以为自己清掉了密钥，而实际上旧 Key 还在用。
     */
    app.put(`${API_PREFIX}/settings/image`, async (c) => {
      const parsed = SaveImageSettingsInput.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) {
        return c.json(
          makeProblem("VALIDATION_FAILED", {
            detail: "地址要以 http:// 或 https:// 开头且能解析，模型名不能为空，尺寸只能是 1k、2k 或 4k。",
            context: { issues: parsed.error.issues },
          }),
          400,
        );
      }
      // 协议层只卡"长得像 http(s) URL"，这里再卡一次"真的能解析"：拼出来是
      // `${baseURL}/images/generations`，解析不了的地址到生图那一刻才炸，那时用户已经等了一分钟
      if (!isParseableUrl(parsed.data.baseURL)) {
        return c.json(
          makeProblem("VALIDATION_FAILED", {
            detail: "这个地址解析不了，检查一下是不是写全了（含域名）。",
          }),
          400,
        );
      }
      try {
        const saved = image.save(parsed.data);
        // 只记地址、模型、档位与尾号：明文密钥连日志都不进
        logger.info("生图配置已更新", { baseURL: saved.baseURL, model: saved.model, size: saved.size, keyTail: saved.keyTail });
        return c.json(saved);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.warn("生图配置没能写进 image.json", { detail });
        return c.json(
          makeProblem("INTERNAL", { detail: "没能保存生图配置（写不进数据目录），设置没有变化。" }),
          500,
        );
      }
    });
  }

  // ── 模型设置 ────────────────────────────────────────────────
  // 三个接口都不返回明文密钥：界面只能看到"配没配"和尾号（《05》§3）。

  /**
   * 模型设置。
   *
   * 注入 provider 时（开发 / E2E / 强制 mock）额外标 injected=true：
   * 那种情况下"用户没配网关"不代表不能聊，首屏据此决定要不要弹启动向导。
   */
  app.get(`${API_PREFIX}/settings/model`, (c) =>
    c.json({ ...model.settings(), injected: options.provider !== undefined }),
  );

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
   * 网关能看到的模型清单。宿主代拉并缓存 1 小时（refresh=1 强制重拉）。
   *
   * 密钥只在宿主进程里拼进请求头，响应里只有模型名——和测试连接同一条安全边界。
   */
  app.get(`${API_PREFIX}/settings/providers/:id/models`, async (c) => {
    const raw = c.req.query("refresh");
    const refresh = raw === "1" || raw === "true";
    try {
      const list = await modelCatalog.listModels(c.req.param("id"), { refresh });
      const cached = modelCatalog.peekCapabilities?.(c.req.param("id"));
      return c.json(ProviderModels.parse({ ...list, embeddings: cached?.embeddings ?? "unknown", ...(cached?.embeddingsReason === undefined ? {} : { embeddingsReason: cached.embeddingsReason }) }));
    } catch (error) {
      if (!(error instanceof ModelCatalogError)) throw error;
      if (error.code === "not_found") {
        return c.json(makeProblem("NOT_FOUND", { detail: error.message }), 404);
      }
      if (error.code === "no_key") {
        return c.json(makeProblem("MODEL_NOT_CONFIGURED", { detail: error.message }), 409);
      }
      // 502 = 上游网关那侧出错。用独立错误码而不是复用 MODEL_UNAVAILABLE（映射 503）：
      // 那个码在别处表示"模型服务暂时不可用"，这里要区分"宿主代拉清单被网关拒绝"。
      return c.json(makeProblem("MODEL_GATEWAY_FAILED", { detail: error.message, retryable: true }), 502);
    }
  });

  /**
   * 探测这个网关（它配的那个模型）支不支持工具调用与流式输出。
   *
   * 没有标准端点可问，所以这里真的发两次极小的 chat/completions（各 max_tokens=1、约 1 token）：
   * 先探 tools，再探 stream。两次而不是一次，是因为网关拒绝时才能分清是哪一项的问题。
   * **只能由用户点「检测」触发**：自动探测等于悄悄花钱（见 capability.ts 顶部说明）。
   *
   * 探测失败不报 5xx：结论本身就是 unknown + 一句原因，界面照常渲染一枚徽章。
   * 只有"找不到这个网关"才 404——那是调用方拿错了 id，不是能力问题。
   */
  app.post(`${API_PREFIX}/settings/providers/:id/probe`, async (c) => {
    const raw = c.req.query("refresh");
    try {
      const capabilities = await modelCatalog.probeCapabilities(c.req.param("id"), {
        refresh: raw === "1" || raw === "true",
      });
      return c.json(ModelCapabilities.parse(capabilities));
    } catch (error) {
      if (!(error instanceof ModelCatalogError)) throw error;
      return c.json(makeProblem("NOT_FOUND", { detail: error.message }), 404);
    }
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
    const dtoOf = (row: ApprovalRow, resumeError?: string | null): ApprovalSummary => {
      const name = approvalAgentName(row);
      names.set(row.sessionId, name);
      return toApprovalDto(row, name, options.workspaceRoot, resumeError ?? row.resumeError);
    };
    const list = rows.map((row) => dtoOf(row));
    // 已批准但续跑不起来的断点不是"等用户决定"，但也不能就这么消失：
    // 它带着 resumeError 混在待办里，用户才知道那件事还没执行、该去恢复什么。
    for (const row of approvals.listStuckResumes()) {
      if (rows.some((pending) => pending.id === row.id)) continue;
      if (sessionId !== undefined && row.sessionId !== sessionId) continue;
      list.push(dtoOf(row));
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
      approvals: rows.map((row) => toApprovalDto(row, nameOf(row), options.workspaceRoot)),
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
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "决定只能是 once / task / always / deny。" }), 400);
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
    const blocker = checkpoint === undefined ? null : recovery.resumeBlocker(checkpoint);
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

    /*
     * 同一批挂起的同指纹审批按同一结论处理。
     *
     * 群聊里两只 Bot 各跑一个回合、撞上同一个操作（都要删 build）时会各挂一张卡，
     * 用户点两次允许、第二次没有任何新信息——那是纯噪声，还容易被"快点过去"点成误批。
     *
     * 三处刻意收窄，每一条都是红线：
     * - 只查本会话（listPending 自带 sessionId，跨会话的合并等于用 A 对话的点头替 B 放行）；
     * - 只认这一刻仍在 pending/suspended 的那批：决定之后才冒出来的同指纹卡不碰，
     *   那会把"这次允许"升级成永久放行（《10-架构/04》§4.3）；
     * - 不写 grants：合并是"这一次一起算"，记住授权是另一件事，混起来就破了权限模型。
     */
    const merged = mergeableApprovalIds(decided, approvals.listPending(decided.sessionId));
    for (const otherId of merged) {
      // CAS 幂等：另一条若刚被单独处理掉，这里拿不到终态也不会出错
      approvals.decide(otherId, parsed.data.decision);
      // 回合还活着（有等待者）：叫醒它，它自己从库里读结论
      waiters.get(otherId)?.();
    }
    if (merged.length > 0) {
      // 连带里可能有重启后挂起的回合（没有等待者、只有断点）。
      // 不能逐条 resumeApproval：同会话第一条续跑就占住 running，后面的只会拿到 busy；
      // 交给按会话串成串行链的那条恢复路径。
      recovery.recoverApprovedCheckpoints(decided.sessionId);
    }

    if (waiter !== undefined) {
      waiter();
      return c.json({ approvalId: id, decision: parsed.data.decision });
    }

    // 挂起的回合：从断点接着跑。这里不 await 整趟——续跑可能很长（模型要重新请求），
    // 让 HTTP 一直挂着，用户点完按钮后界面会以为网络卡了。事件会通过 SSE 推过去。
    // checkpoint 在 waiter === undefined 分支里一定存在（上面已判过两种都没有的情况）。
    const resumed = checkpoint === undefined ? null : recovery.resumeApproval(checkpoint, parsed.data.decision);
    if (resumed === null || !resumed.ok) {
      // 极小概率的竞态：预检之后另一条消息抢到了 running。审批已是终态，断点留着，
      // 让 GET /v1/approvals 如实报“尚未执行”，而不是假装成功。
      if (resumed !== null) approvals.setResumeError(id, resumed.message);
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
  const checkpointScan = recovery.recoverApprovedCheckpoints();
  // 群聊回合计划也要在所有函数定义之后恢复。放在断点恢复之后：
  // 断点续跑会先占住会话，计划恢复发现会话忙就保留到下次启动，不会抢同一条消息流。
  const planScan = recovery.recoverTurnPlans();
  /**
   * 恢复是异步的（这两次调用回来时链才刚排上），所以启动**只记账、不等它**：
   * 等下去就是把几十分钟的续跑搬到开窗之前，而且恢复失败更不该把宿主起崩。
   * 以前扫描失败只有 logger 深处一行 error，外面看不出"这一次压根没扫成"；
   * 现在把两边的结果并成一行，排障时一眼能分清"没东西要恢复"和"恢复没扫成"。
   */
  logger.info("启动恢复已排队", {
    checkpointSessions: checkpointScan.resumed,
    planSessions: planScan.resumed,
    failed: checkpointScan.failed + planScan.failed,
  });

  return app;
}

/** 生成一个进程唯一的访问令牌 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}
