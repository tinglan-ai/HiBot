// 协议这边只留类型：渲染器不 import 任何 zod 运行时（首屏预算，校验改走 ./event-parse.ts），
// 值一律用 type 导入，打包时整段被抹掉。需要纯值（工具词表、格式化函数）时从
// "@hibot/protocol/pure" 取——那条子路径不引 zod。
import type {
  AgentSummary,
  ApprovalSummary,
  AvatarSize,
  AvatarUploadInput,
  BudgetSettings,
  BudgetStatus,
  CompactionPayload,
  CreateAgentInput,
  DomainEvent,
  GrantSummary,
  GroupSummaryResponse,
  HealthResponse,
  ImagePruneResult,
  ImageSettings,
  ImageStorage,
  ImportResult,
  MemoryEntry,
  MessageDelegation,
  ModelSettings,
  ModelTestResult,
  PermissionSettings,
  PersonaVersion,
  ProviderModels,
  ProviderList,
  RewritePersonaInput,
  ProviderSettings,
  SaveImageSettingsInput,
  SaveModelSettingsInput,
  SkillDetail,
  SkillSummary,
  UpdateApplyResult,
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateSettings,
  SaveProviderInput,
  SearchHit,
  SessionSummary,
  RunPreview,
  RunRevertResult,
  TaskOutput,
  TaskSteps,
  TaskSummary,
  UpdateAgentInput,
  UsageResponse,
} from "@hibot/protocol";

export interface ContextSettings {
  compactionEnabled: boolean;
  artifactRetentionDays: number;
}

/**
 * 生图配置的类型对外仍然从 client 取（界面只认这一层）。
 *
 * 定义只有 @hibot/protocol 那一份；这里 re-export 而不是各写一份形状，
 * 免得某天宿主加了字段、界面还在用影子类型。
 */
export type {
  ImagePruneResult,
  ImageSettings,
  ImageSize,
  ImageStorage,
  SaveImageSettingsInput,
} from "@hibot/protocol";
import { parseDomainEvent } from "./event-parse.js";
import { classifyProbe, PROBE_INTERVAL_MS, PROBE_TIMEOUT_MS, shouldProbe } from "./health-probe.js";

/**
 * 宿主客户端。唯一职责：把 HTTP 命令与 SSE 流包成类型安全的方法。
 * 渲染器里没有其它 transport（RPC 契约 §1）。
 */
export type MemorySearchEntry = MemoryEntry & { score: number };

export interface SearchResponseWithTitles {
  hits: SearchHit[];
  sessions?: Array<{ sessionId: string; title: string; score: number }>;
}

export interface HibotClient {
  health(): Promise<HealthResponse>;
  /** 左栏的 Bot 列表。带 sessionId / lastActiveAt，切换时不用再问一次会话 */
  listAgents(): Promise<AgentSummary[]>;
  createAgent(input: CreateAgentInput): Promise<AgentSummary>;
  updateAgent(agentId: string, input: UpdateAgentInput): Promise<AgentSummary>;
  /**
   * 归档（软删）。只是从列表里收起来：会话和消息都留着，
   * 所以用户点错了还能从「已归档」里请回来，不是不可逆操作。
   */
  archiveAgent(agentId: string): Promise<boolean>;
  /** 已归档的 Bot。和 listAgents 分开取：正常列表里不该出现它们 */
  listArchivedAgents(): Promise<AgentSummary[]>;
  /** 取消归档；返回恢复后的 Bot（可能带新的 sessionId/lastActiveAt） */
  restoreAgent(agentId: string): Promise<AgentSummary>;
  /** 人格历史。每保存一次人格留一版，最近 20 版 */
  listPersonaVersions(agentId: string): Promise<PersonaVersion[]>;
  /** 回滚到某一版；回滚本身也记一版，所以滚错了还能滚回来。expectedUpdatedAt 用来拦住过期的编辑 */
  rollbackPersona(agentId: string, versionId: number, expectedUpdatedAt?: number): Promise<AgentSummary>;
  /**
   * 说话式改写人格：给一句要求，模型返回改写后的草稿文本。
   *
   * 只是草稿：宿主不落库，用户点保存才写进 Bot。
   */
  rewritePersona(input: RewritePersonaInput): Promise<string>;
  /** 上传裁剪好的 32/64/128 三张 PNG，返回内容 id；成功后用 avatarUrl 取图 */
  uploadAvatar(input: AvatarUploadInput): Promise<string>;
  /** 头像图片地址。GET /v1/avatars 免鉴权，<img src> 可以直接用 */
  avatarUrl(id: string, size: AvatarSize): string;
  /** 会话列表。传 agentId 只看这个 Bot 的——「对话」面板要的是当前同事的对话，不是全部 */
  listSessions(agentId?: string): Promise<SessionSummary[]>;
  /** 单个会话的摘要：重启后按 agent.sessionId 恢复时，标题与群成员只能从这里拿 */
  getSession(sessionId: string): Promise<SessionSummary>;
  /** 重命名会话。标题会 trim；空标题宿主会拒 */
  renameSession(sessionId: string, title: string): Promise<SessionSummary>;
  /** 改群聊「未点名时谁回」。只动策略这一列，不刷新会话的更新时间与排序 */
  setSessionReplyPolicy(
    sessionId: string,
    replyPolicy: "all" | "primary",
  ): Promise<SessionSummary>;
  /**
   * 删除会话（软删）。聊天记录从所有列表里消失，但审计证据保留——
   * 审计是追加式的，删会话不该把"它当时想干什么"一起抹掉。
   */
  deleteSession(sessionId: string): Promise<boolean>;
  /** 在这个 Bot 的消息里搜一句话。跨会话，返回片段与所属会话 */
  searchMessages(query: string, agentId: string, limit?: number): Promise<SearchHit[]>;
  searchWithScope(
    query: string,
    agentId: string,
    options?: { limit?: number; scope?: "messages" | "titles" | "all" },
  ): Promise<SearchResponseWithTitles>;
  searchAgentMemory(agentId: string, query: string, limit?: number): Promise<MemorySearchEntry[]>;
  /** 导出为 Markdown 文本。不直接落盘：落哪由外壳弹保存框决定 */
  exportSession(sessionId: string): Promise<string>;
  /**
   * 导出整台机器（full）或只有配置（config），返回 JSON 文本。
   *
   * 不落盘：和单会话导出一样，路径由外壳的保存框决定。
   * 包里没有任何密钥——这不是为了"轻"，是因为它会被拷到别的机器、发给别人。
   */
  exportBundle(scope: "full" | "config"): Promise<string>;
  /**
   * 导入一个导出包（原样的 JSON 文本，不在这里再 stringify 一遍）。
   *
   * 合并、不覆盖：同名 Bot 跳过，会话/消息 id 冲突时新建 id，一条现有数据都不删。
   * 宿主那边整段在一个事务里，失败就整体回滚——返回 400 时库里什么都没变。
   */
  importBundle(json: string): Promise<ImportResult>;
  /** 审计 CSV 文本。只含脱敏后的参数预览，不带完整参数 */
  exportAuditCsv(): Promise<string>;
  /** 任务中心：按状态取任务（active/done/all），面板与徽标共用 */
  listTasks(status?: "active" | "done" | "all", limit?: number): Promise<TaskSummary[]>;
  /** 单条任务详情；列表轮询之外的点开刷新用 */
  getTask(taskId: string): Promise<TaskSummary>;
  /** 从 offset 开始读任务增量输出；offset 传上一次的 nextOffset */
  readTaskOutput(taskId: string, offset?: number): Promise<TaskOutput>;
  /**
   * 一条任务的步骤与产物（HIB-068）。
   *
   * 只有"这一轮起了后台任务"才记，所以多数任务有步骤、少数没有——空数组不是错误。
   * 进行中的任务也照常返回（此刻可能只有几步），面板跟着输出一起轮询它。
   */
  getTaskSteps(taskId: string): Promise<TaskSteps>;
  /** 保留单个任务产物，使其不再被 30 天记录层清理标记为过期。 */
  retainTaskArtifact(taskId: string, artifactId: string): Promise<{ retained: boolean }>;
  /** 手动触发一次任务产物记录层清理。 */
  pruneTaskArtifacts(): Promise<{ scanned: number; marked: number; skipped: number }>;
  /** 停止任务。幂等：已结束或找不到对应进程返回 false */
  stopTask(taskId: string): Promise<boolean>;
  /** 撤销前的清单（B0）：一次请求拿到"会动哪些文件" */
  previewRun(runId: string): Promise<RunPreview>;
  /** 撤销一轮；返回三块结果与一个 undoRunId（撤销本身可撤销） */
  revertRun(runId: string): Promise<RunRevertResult>;
  /**
   * 续跑一条被宿主重启打断的任务（M3 断点续跑）。
   *
   * confirm 是"用户已经看过后果"的证据：不可自动续跑的任务（今天是全部命令任务）
   * 宿主会要求它，否则回 409——重跑会把上次已经做过的改动再做一遍。
   * 返回的是**新起来的那条**任务，不是被续的那条（输出、退出码、耗时都是新的）。
   */
  resumeTask(taskId: string, options?: { confirm?: boolean }): Promise<TaskSummary>;
  /**
   * 用量汇总：token 数与**估算**花费。
   *
   * 设置里的三个口径（今天 / 近 7 天 / 全部）与任务详情共用这一个接口：
   * from/to 是 epoch ms（缺省不限），groupBy 缺省按天，taskId 给了就只看那个任务。
   * 没有数据时 total 全 0、groups 是空数组——不是错误。
   */
  getUsage(query?: {
    from?: number;
    to?: number;
    groupBy?: "day" | "agent";
    taskId?: string;
  }): Promise<UsageResponse>;
  /**
   * 预算与今天的水位（M3「可靠」）。
   *
   * level 与 hit 由宿主算好：界面自己再乘一遍比例，迟早和"拦截时用的那个数"对不上，
   * 于是出现"界面上写着 95%、发出去却被拦住"。
   */
  getBudget(): Promise<BudgetStatus>;
  /** 保存预算，返回存完重算过的水位。没设过就是"全不限"，不是 404 */
  saveBudget(settings: BudgetSettings): Promise<BudgetStatus>;
  /**
   * 更新设置 + 当前版本（M3 收尾）。
   *
   * 版本一起给：界面要显示"你现在是 0.1.0"，而版本只在宿主手里（package.json）；
   * 让渲染器自己再读一遍就是第二份真相。
   */
  getUpdateSettings(): Promise<{ settings: UpdateSettings; current: string }>;
  /** 保存更新设置，返回存完的那份（地址可能已被宿主规整） */
  saveUpdateSettings(settings: UpdateSettings): Promise<{ settings: UpdateSettings; current: string }>;
  /**
   * 检查更新：最新 / 有新版 / 检查不了。
   *
   * 网络失败也走 200 + state:"unavailable"，所以点"检查更新"不会抛异常——
   * 界面只需要按 state 画，不用 try/catch。
   */
  checkUpdate(): Promise<UpdateCheckResult>;
  /**
   * 下载并校验更新包（不安装）。
   *
   * 不带任何参数：地址、版本、摘要都由宿主自己重新读配置、重新拉清单决定。
   * 客户端能传这些就等于能指挥宿主去下载任意地址、或用自己填的摘要过关。
   */
  downloadUpdate(): Promise<UpdateDownloadResult>;
  /**
   * 装（应用更新）。
   *
   * 同样不带参数：装哪个包由宿主从"待装记录"里读、落盘摘要还要再算一遍。
   * 成功即 202 + state:"applying"——**应用真的会退出**，界面这时不能再让用户点别的。
   */
  applyUpdate(): Promise<UpdateApplyResult>;
  createSession(agentId: string, title?: string, participantIds?: string[]): Promise<SessionSummary>;
  /** 群聊加人；返回更新后的会话（参与者已变）。已在群里时幂等 */
  addParticipant(sessionId: string, agentId: string): Promise<SessionSummary>;
  /** 群聊请人退群；主 Bot 退不了，宿主会拒 */
  removeParticipant(sessionId: string, agentId: string): Promise<SessionSummary>;
  /**
   * 群聊摘要（M3）。
   *
   * 没有摘要时 summary 是 null，不是错误：「还没总结过」是一个合法状态。
   * staleCount 是宿主算好的"覆盖点之后还有几条"，界面直接显示，不自己数。
   */
  getSessionSummary(sessionId: string): Promise<GroupSummaryResponse>;
  /**
   * 生成/更新摘要。**这是一次真实的模型调用**，只由用户点按钮触发。
   *
   * degraded=true 表示模型没按 JSON 回：text 是它的原话、points 为空。
   * 那种情况不是失败，界面照常显示那句话。
   */
  generateSessionSummary(sessionId: string): Promise<GroupSummaryResponse>;
  /**
   * 历史消息一页（按 seq 升序）。
   *
   * 不传 before 取最近 limit 条；翻更早时把上一页的 oldestSeq 作为 before 传回。
   * hasMore 只表示"这一页之前还有"，不再靠"返回条数 == limit"猜。
   */
  listMessages(
    sessionId: string,
    opts?: { before?: number; limit?: number },
  ): Promise<MessagePage>;
  sendMessage(sessionId: string, text: string, clientMessageId: string): Promise<void>;
  /**
   * 重新生成一条用户消息的回复。
   *
   * 与 sendMessage 的区别：用户消息已经落库，宿主只重跑助手回合，不会再插一遍用户消息。
   * 失败留下的半截回复会保留；已有完成回复时宿主返回 409。
   */
  retryMessage(sessionId: string, messageId: string): Promise<void>;
  /** 中断当前回合；没有回合在跑时返回 false（幂等） */
  interrupt(sessionId: string): Promise<boolean>;
  /** 审批决定。once = 只这一次，task = 本任务内允许，always = 批准并记住（需要 grantScope），deny = 拒绝 */
  decideApproval(approvalId: string, decision: "once" | "task" | "always" | "deny"): Promise<void>;
  /** 恢复待决审批（应用重连时用） */
  listApprovals(sessionId: string): Promise<ApprovalView[]>;
  /**
   * 所有会话的待审批。顶栏的「需要你」要回答的是"现在有几件事在等我"，
   * 而不是"当前这个对话里有没有"——切走一个 Bot 时用户也在等。
   */
  listPendingApprovals(): Promise<ApprovalSummary[]>;
  /**
   * 已处理的审批（批准/拒绝/超时），按处理时间倒序。
   *
   * 待办列表回答不了"上周它想删我什么、我拒了没有"——那个问题要靠这份历史。
   */
  listApprovalHistory(limit?: number): Promise<ApprovalSummary[]>;
  /** 记住过的授权。用户有权知道"我到底给了它多少权限" */
  listGrants(): Promise<GrantSummary[]>;
  /** 撤销一条授权；返回 false 表示宿主那边本来就没有这条 */
  revokeGrant(fingerprint: string): Promise<boolean>;
  /**
   * 权限档位现状：宿主全局档位与它决定的「上限」。
   *
   * Bot 表单靠它说真话：生效档位取全局与 Bot 中更严的那个，选了高于上限的档不会生效，
   * 界面必须当场说明，而不是等用户点了保存、发现什么都没变。
   */
  getPermissionSettings(): Promise<PermissionSettings>;
  /**
   * 改宿主的全局档位（设置 → 权限）。写完当场生效，不需要重启。
   *
   * 回包就是新的现状：界面直接用它渲染，不必再 GET 一次——
   * 两次请求之间档位再被别处改掉的话，"刚设置的"和"现在生效的"就会打架。
   */
  setGlobalPermission(global: PermissionSettings["global"]): Promise<PermissionSettings>;
  /** 模型接入配置；密钥只回流尾号，明文永远不出宿主进程 */
  getModelSettings(): Promise<ModelSettings>;
  /** 技能列表；传 agentId 时附带当前 Bot 的启用状态。 */
  listSkills(agentId?: string): Promise<SkillSummary[]>;
  /** 技能详情，包含正文与 references。 */
  getSkill(id: string): Promise<SkillDetail>;
  /** 为当前 Bot 启用技能，返回最终启用状态。 */
  enableSkill(id: string, agentId: string): Promise<boolean>;
  /** 为当前 Bot 停用技能；宿主返回 204 空体。 */
  disableSkill(id: string, agentId: string): Promise<void>;
  /** 删除技能目录及其授权记录；宿主返回 204 空体。 */
  removeSkill(id: string): Promise<void>;
  /** 导入一个技能目录的文件集合，返回新技能摘要。 */
  importSkill(files: Array<{ path: string; content: string }>): Promise<SkillSummary>;
  /** 上下文压缩开关；默认开启，关闭后回到模型上下文上限报错路径。 */
  getContextSettings(): Promise<ContextSettings>;
  setContextSettings(settings: Partial<ContextSettings> | boolean): Promise<ContextSettings>;
  /** 更新压缩摘要正文；仅替换 summary 并标记 edited=true，返回更新后的完整 CompactionPayload。 */
  updateCompactionSummary(sessionId: string, partId: string, summary: string): Promise<CompactionPayload>;
  /** 保存后返回最新配置；apiKey 省略 = 沿用已存的密钥 */
  saveModelSettings(input: SaveModelSettingsInput): Promise<ModelSettings>;
  /** 用宿主里"已保存"的配置真打一次请求，结果拿人话回来 */
  testModel(): Promise<ModelTestResult>;
  /** 所有网关（只有尾号）与默认网关。每只 Bot 可以在自己的设置里挑一个 */
  listProviders(): Promise<ProviderList>;
  /** 新网关；第一个会自动成为默认网关 */
  createProvider(input: SaveProviderInput): Promise<ProviderSettings>;
  /** 改网关；apiKey 省略 = 沿用已存的密钥 */
  updateProvider(providerId: string, input: SaveProviderInput): Promise<ProviderSettings>;
  /** 删网关；默认网关与最后一个网关删不掉（宿主会拒） */
  removeProvider(providerId: string): Promise<boolean>;
  /** 设默认网关：没单独挑网关的 Bot 与新建的 Bot 都用它 */
  setDefaultProvider(providerId: string): Promise<ProviderList>;
  /** 测某个网关通不通（不传 = 默认网关） */
  testProvider(providerId: string | null): Promise<ModelTestResult>;
  /** 某个网关能看到的模型清单。refresh = true 绕过宿主缓存（用户点「刷新」） */
  listProviderModels(providerId: string, refresh?: boolean): Promise<ProviderModels>;
  /** 生图网关配置。与对话网关分开的一份，密钥同样只有尾号 */
  getImageSettings(): Promise<ImageSettings>;
  /** 保存后返回最新配置；apiKey 省略 = 沿用已存的密钥 */
  saveImageSettings(input: SaveImageSettingsInput): Promise<ImageSettings>;
  /** 生图图片占了多少磁盘（设置里显示「N 张 · M MB」） */
  getImageStorage(): Promise<ImageStorage>;
  /** 删掉没有被任何消息引用的图；返回删了几张、释放多少字节 */
  pruneImages(): Promise<ImagePruneResult>;
  /**
   * 订阅事件流；返回取消函数。
   *
   * 断线不会停：自动退避重连（1/2/4/8/15s），并用 last-event-id 让宿主补发断线期间的事件。
   * onOpen 在每次连接建立时调用（含重连成功），界面靠它把"离线"切回"在线"。
   *
   * restarted = 宿主换了实例（重启过）。它的 seq 从 1 重新计数，界面必须把事件水位
   * （ChatState.lastSeq）归零，否则新事件全被当成重放丢掉，界面看着完全不动。
   */
  subscribe(
    onEvent: (event: DomainEvent) => void,
    onError: (message: string) => void,
    onOpen?: (info: { restarted: boolean }) => void,
  ): () => void;
}

/*
 * 生图网关配置的类型现在只有一份：@hibot/protocol 的 ImageSettings / SaveImageSettingsInput
 * （上面按 type 导入）。之前这里临时写过一份最小形状，合并时已删——两套形状迟早漂开。
 */

export interface PartView {
  id: string;
  kind: "text" | "reasoning" | "tool_call" | "attachment" | "compaction";
  content: string;
}

export interface ApprovalView {
  id: string;
  toolName: string;
  description: string;
  reason: string;
  argsPreview: string;
  /** 目标绝对路径；没有路径参数时为 null */
  targetPath: string | null;
  /** 影响面：用户点允许前必须看到这一句 */
  impact: string;
  /** 删除 / 命令 / 密钥文件 / 系统目录 */
  highRisk: boolean;
  grantScope: "exact_args" | "command_text" | "path" | "host" | null;
  expiresAt: number;
  /** 待办列表里才有：suspended 的卡要标"已挂起" */
  status?:
    | "pending"
    | "suspended"
    | "approved_once"
    | "approved_task"
    | "approved_always"
    | "denied"
    | "expired"
    | "revoked"
    | undefined;
  /** 上次续跑失败的原因（恢复不了的断点） */
  resumeError?: string | null | undefined;
  /** 复核没过的原因：只有 revoked 带，历史里要写出来（批次 A2） */
  revokedReason?: string | null | undefined;
  /** 后台回合的审批（定时规则、重启后补跑）：等 12 小时，临近过期要提醒（批次 A4） */
  background?: boolean | undefined;
}

export interface MessageView {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  /** 群聊里这条回复的作者；用户消息与升级前的历史为 null */
  authorAgentId: string | null;
  /**
   * 这条回复是被哪位同事委派出来的；null = 不是委派。
   *
   * 可选是因为旧宿主的历史接口没有这个字段（升级前的会话不该因此读不出来），
   * 进 store 前由 chat.ts 统一归一成 null，界面只处理"有对象 / null"两种状态。
   */
  delegation?: MessageDelegation | null;
  createdAt: number;
  parts: PartView[];
  /**
   * 这条回复被模型的最大长度掐断了（宿主的 message.completed 带着它）。
   *
   * 只有"刚刚结束的那一轮"会有：它不是一个落库的字段，历史接口不返回，
   * 重开会话就没了——那也正好，提示本来只对"刚看完这段回答"的人有意义。
   */
  truncated?: boolean;
  /**
   * 发送时的幂等键。只有历史接口会带（事件里没有这个字段）。
   * 发送失败后要靠它认出"服务器其实已经收下了哪一条"，才不会把成功当失败重发。
   */
  clientMessageId?: string | null;
}

/** 一页历史消息。oldestSeq 用来请求更早的一页（空页为 null） */
export interface MessagePage {
  messages: MessageView[];
  hasMore: boolean;
  oldestSeq: number | null;
}

/**
 * 重连退避：0.5/1/2/4/8 秒指数增长，第 6 次起封顶 10 秒（《20-前端/03》§3.3）。
 * 首次 0.5 秒是为了本地宿主重启那种"几十毫秒就好"的情况：等 1 秒纯属白等。
 */
function reconnectDelayMs(attempt: number): number {
  return attempt >= 5 ? 10_000 : 500 * 2 ** attempt;
}

/**
 * 读超时：宿主每 15 秒发一次心跳注释，30 秒没收到任何字节就当作半开连接。
 * 没有它，TCP 半开时 read() 会永久挂起——既不报错也不重连，界面显示"已连接"却什么都收不到。
 */
const HEARTBEAT_TIMEOUT_MS = 30_000;

/**
 * 看门狗与静默探测共用的这一拍（原来的名字是 HEARTBEAT_CHECK_MS，5 秒）。
 *
 * 为什么改成 0.5 秒：探测要在"安静满 3 秒"之后尽快发出去，5 秒的粒度会把 3 秒
 * 实际拖成 5 秒——用户要的那几秒就被这只表吃掉了。代价是每秒两次 Date.now() 比较。
 */
const WATCHDOG_TICK_MS = 500;

/**
 * 从 SSE 帧里取宿主的实例 id：宿主连接后先发一帧注释 `: connected <instanceId>`。
 * 不是这种帧（或没带 id）返回 null——老宿主没有这一帧，不能因此挡住正常事件。
 */
function instanceIdOf(frame: string): string | null {
  for (const line of frame.split(/\r?\n/)) {
    if (!line.startsWith(":")) continue;
    const text = line.slice(1).trim();
    if (!text.startsWith("connected")) continue;
    const id = text.slice("connected".length).trim();
    return id.length > 0 ? id : null;
  }
  return null;
}

/** JSON.parse 的静默版：坏帧返回 undefined，由调用方决定丢弃还是上报。 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 渲染器里默认的客户端。
 *
 * 为什么要这么一个函数：设置面板里「数据」那一块拿不到 App 里那个 client
 * （面板的 props 不归这条支线改），而 window.hibot 上已经有 origin/token。
 * 组件测试是直接调用组件函数（Node 里没有 window），这时返回 null，
 * 「数据」整块退化成禁用加一句说明，而不是让整个设置面板渲染失败。
 */
export function currentClient(): HibotClient | null {
  if (typeof window === "undefined") return null;
  const hibot = window.hibot;
  if (typeof hibot?.origin !== "string" || typeof hibot.token !== "string") return null;
  return createClient(hibot.origin, hibot.token);
}

/**
 * 头像图片地址。
 *
 * 不把 origin 当参数传：渲染器里到处都是组件，多传一层就多一个传错的机会；
 * preload 已经把宿主 origin 注入到 window.hibot。
 */
export function avatarUrl(id: string, size: AvatarSize): string {
  return `${window.hibot.origin}/v1/avatars/${encodeURIComponent(id)}?size=${size}`;
}

/**
 * Bot 生成的图片地址。
 *
 * 片段里给的 url 是**相对宿主**的路径（/v1/blobs/<sha256>），渲染器里拿到的是
 * "http://127.0.0.1:<port>" 这个 origin。与 avatarUrl 同一个取法：读 preload 注入的
 * window.hibot，不在调用点多传一层 origin（多传一层就多一次传错的机会）。
 */
export function blobUrl(path: string): string {
  return `${window.hibot.origin}${path}`;
}

/**
 * 宿主明确回了 HTTP 错误。
 *
 * 与"fetch 自己抛错"（断网、宿主没起来）必须分开：前者说明请求至少到达了宿主，
 * 界面据此决定是"重新生成"还是"重试"；统一成 Error 就只能靠猜。
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * 宿主回的错误说明。
 *
 * 导出/导入这类接口会回 RFC 9457 的 detail（"这个文件不是合法的 JSON"这种能直接给用户看的话），
 * 直接甩 HTTP 500 等于什么都没说。
 */
async function failureDetail(res: Response): Promise<string> {
  const body = await res.text();
  try {
    // as: 只读一个可选字段，读不到就退回原文；不属于形状检查逃逸
    return (JSON.parse(body) as { detail?: string }).detail ?? body;
  } catch {
    return body;
  }
}

export function createClient(origin: string, token: string): HibotClient {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${origin}${path}`, { ...init, headers: { ...headers, ...init?.headers } });
    if (!res.ok) throw new ApiError((await failureDetail(res)) || `HTTP ${res.status}`, res.status);
    // as: 响应形状由 @hibot/protocol 的 schema 定义，这里的 T 是调用方按契约给的
    return (await res.json()) as T;
  }

  /** 纯文本应答（导出包 JSON / 审计 CSV）。错误仍然走同一条 detail 读取 */
  async function plainText(path: string): Promise<string> {
    const res = await fetch(`${origin}${path}`, { headers });
    if (!res.ok) throw new ApiError((await failureDetail(res)) || `HTTP ${res.status}`, res.status);
    return await res.text();
  }

  async function noContent(path: string, init?: RequestInit): Promise<void> {
    const res = await fetch(`${origin}${path}`, { ...init, headers: { ...headers, ...init?.headers } });
    if (!res.ok) throw new ApiError((await failureDetail(res)) || `HTTP ${res.status}`, res.status);
  }

  return {
    health: () => json<HealthResponse>("/v1/health"),

    async listAgents() {
      const r = await json<{ agents: AgentSummary[] }>("/v1/agents");
      return r.agents;
    },

    async createAgent(input) {
      const r = await json<{ agent: AgentSummary }>("/v1/agents", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return r.agent;
    },

    async updateAgent(agentId, input) {
      const r = await json<{ agent: AgentSummary }>(`/v1/agents/${agentId}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      });
      return r.agent;
    },

    async archiveAgent(agentId) {
      const body = await json<{ archived: boolean }>(`/v1/agents/${encodeURIComponent(agentId)}`, {
        method: "DELETE",
      });
      return body.archived;
    },

    async listArchivedAgents() {
      const body = await json<{ agents: AgentSummary[] }>("/v1/agents/archived");
      return body.agents;
    },

    async restoreAgent(agentId) {
      const body = await json<{ agent: AgentSummary }>(`/v1/agents/${encodeURIComponent(agentId)}/restore`, {
        method: "POST",
      });
      return body.agent;
    },

    async listPersonaVersions(agentId) {
      const body = await json<{ versions: PersonaVersion[] }>(
        `/v1/agents/${encodeURIComponent(agentId)}/persona/versions`,
      );
      return body.versions;
    },

    async rollbackPersona(agentId, versionId, expectedUpdatedAt) {
      const body = await json<{ agent: AgentSummary }>(
        `/v1/agents/${encodeURIComponent(agentId)}/persona/rollback`,
        {
          method: "POST",
          body: JSON.stringify({
            versionId,
            // 不传就保持旧行为；传了宿主会拿它做乐观并发校验
            ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
          }),
        },
      );
      return body.agent;
    },

    async rewritePersona(input) {
      const body = await json<{ persona: string }>("/v1/persona/rewrite", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return body.persona;
    },

    async uploadAvatar(input) {
      const body = await json<{ id: string }>("/v1/avatars", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return body.id;
    },

    avatarUrl,

    async listTasks(status = "all", limit = 50) {
      const params = new URLSearchParams({ status, limit: String(limit) });
      const body = await json<{ tasks: TaskSummary[] }>(`/v1/tasks?${params.toString()}`);
      return body.tasks;
    },

    async getTask(taskId) {
      const body = await json<{ task: TaskSummary }>(`/v1/tasks/${encodeURIComponent(taskId)}`);
      return body.task;
    },

    async readTaskOutput(taskId, offset = 0) {
      return await json<TaskOutput>(`/v1/tasks/${encodeURIComponent(taskId)}/output?offset=${offset}`);
    },

    async getTaskSteps(taskId) {
      return await json<TaskSteps>(`/v1/tasks/${encodeURIComponent(taskId)}/steps`);
    },

    async retainTaskArtifact(taskId, artifactId) {
      return await json<{ retained: boolean }>(
        `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}/retain`,
        { method: "PUT" },
      );
    },

    async pruneTaskArtifacts() {
      return await json<{ scanned: number; marked: number; skipped: number }>("/v1/tasks/artifacts/prune", {
        method: "POST",
      });
    },

    async stopTask(taskId) {
      const body = await json<{ stopped: boolean }>(`/v1/tasks/${encodeURIComponent(taskId)}/stop`, {
        method: "POST",
      });
      return body.stopped;
    },

    /** 撤销前的清单（B0）：会恢复哪些、会删哪些、哪几个撤不回来 */
    async previewRun(runId) {
      return await json<RunPreview>(`/v1/runs/${encodeURIComponent(runId)}`);
    },

    /**
     * 撤销一轮。
     *
     * 返回值里的 undoRunId 是"撤销这次撤销"的入口——撤销前宿主先把当前内容记了下来，
     * 所以误点一次也回得去。
     */
    async revertRun(runId) {
      return await json<RunRevertResult>(`/v1/runs/${encodeURIComponent(runId)}/revert`, { method: "POST" });
    },

    async resumeTask(taskId, options) {
      const body = await json<{ task: TaskSummary }>(
        `/v1/tasks/${encodeURIComponent(taskId)}/resume`,
        {
          method: "POST",
          body: JSON.stringify({ confirm: options?.confirm === true }),
        },
      );
      return body.task;
    },

    async getUsage(query) {
      const params = new URLSearchParams();
      if (query?.from !== undefined) params.set("from", String(query.from));
      if (query?.to !== undefined) params.set("to", String(query.to));
      if (query?.groupBy !== undefined) params.set("groupBy", query.groupBy);
      if (query?.taskId !== undefined) params.set("taskId", query.taskId);
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      return await json<UsageResponse>(`/v1/usage${suffix}`);
    },

    getBudget: () => json<BudgetStatus>("/v1/budget"),

    async saveBudget(settings) {
      return await json<BudgetStatus>("/v1/budget", {
        method: "PUT",
        body: JSON.stringify(settings),
      });
    },

    getUpdateSettings: () => json<{ settings: UpdateSettings; current: string }>("/v1/update/settings"),

    async saveUpdateSettings(settings) {
      return await json<{ settings: UpdateSettings; current: string }>("/v1/update/settings", {
        method: "PUT",
        body: JSON.stringify(settings),
      });
    },

    async checkUpdate() {
      return await json<UpdateCheckResult>("/v1/update/check");
    },

    async downloadUpdate() {
      return await json<UpdateDownloadResult>("/v1/update/download", { method: "POST" });
    },

    async applyUpdate() {
      // 202 也算 ok：它是"已经受理、正在装"，不是错误
      return await json<UpdateApplyResult>("/v1/update/apply", { method: "POST" });
    },

    async listSessions(agentId) {
      const query = agentId === undefined ? "" : `?agentId=${encodeURIComponent(agentId)}`;
      const r = await json<{ sessions: SessionSummary[] }>(`/v1/sessions${query}`);
      return r.sessions;
    },

    async getSession(sessionId) {
      const body = await json<{ session: SessionSummary }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
      );
      return body.session;
    },

    async renameSession(sessionId, title) {
      const body = await json<{ session: SessionSummary }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
        { method: "PATCH", body: JSON.stringify({ title }) },
      );
      return body.session;
    },

    async setSessionReplyPolicy(sessionId, replyPolicy) {
      const body = await json<{ session: SessionSummary }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
        { method: "PATCH", body: JSON.stringify({ replyPolicy }) },
      );
      return body.session;
    },

    async deleteSession(sessionId) {
      const body = await json<{ archived: boolean }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" },
      );
      return body.archived;
    },

    async searchMessages(query, agentId, limit = 20) {
      const params = new URLSearchParams({ q: query, agentId, limit: String(limit) });
      const body = await json<{ hits: SearchHit[] }>(`/v1/search?${params.toString()}`);
      return body.hits;
    },

    async searchWithScope(query, agentId, options = {}) {
      const params = new URLSearchParams({ q: query, agentId, limit: String(options.limit ?? 20) });
      if (options.scope !== undefined) params.set("scope", options.scope);
      return await json<SearchResponseWithTitles>(`/v1/search?${params.toString()}`);
    },

    async searchAgentMemory(agentId, query, limit = 20) {
      const params = new URLSearchParams({ q: query, limit: String(limit) });
      const body = await json<{ entries: MemorySearchEntry[] }>(
        `/v1/agents/${encodeURIComponent(agentId)}/memory/search?${params.toString()}`,
      );
      return body.entries;
    },

    async exportSession(sessionId) {
      const res = await fetch(`${origin}/v1/sessions/${encodeURIComponent(sessionId)}/export`, { headers });
      if (!res.ok) throw new Error(`导出失败：HTTP ${res.status}`);
      return await res.text();
    },

    exportBundle: (scope) => plainText(`/v1/export?scope=${scope}`),

    async importBundle(payload) {
      // body 直接给原文件文本：宿主按"外部文件"解析它，多一次 stringify 只会多一处会猜的地方
      return await json<ImportResult>("/v1/import", { method: "POST", body: payload });
    },

    exportAuditCsv: () => plainText("/v1/audit.csv"),

    async createSession(agentId, title, participantIds) {
      const r = await json<{ session: SessionSummary }>("/v1/sessions", {
        method: "POST",
        body: JSON.stringify({
          agentId,
          ...(title ? { title } : {}),
          // 群聊：>=1 个额外参与者。不传就是单聊，与旧调用方一致
          ...(participantIds && participantIds.length > 0 ? { participantIds } : {}),
        }),
      });
      return r.session;
    },

    async addParticipant(sessionId, agentId) {
      const body = await json<{ session: SessionSummary }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/participants`,
        { method: "POST", body: JSON.stringify({ agentId }) },
      );
      return body.session;
    },

    async removeParticipant(sessionId, agentId) {
      const body = await json<{ session: SessionSummary }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(agentId)}`,
        { method: "DELETE" },
      );
      return body.session;
    },

    getSessionSummary: async (sessionId) =>
      await json<GroupSummaryResponse>(`/v1/sessions/${encodeURIComponent(sessionId)}/summary`),

    async generateSessionSummary(sessionId) {
      return await json<GroupSummaryResponse>(`/v1/sessions/${encodeURIComponent(sessionId)}/summary`, {
        method: "POST",
      });
    },

    async listMessages(sessionId, opts) {
      const params = new URLSearchParams();
      if (opts?.before !== undefined) params.set("before", String(opts.before));
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      const query = params.size > 0 ? `?${params.toString()}` : "";
      return await json<MessagePage>(`/v1/sessions/${encodeURIComponent(sessionId)}/messages${query}`);
    },

    async sendMessage(sessionId, text, clientMessageId) {
      await json(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text, clientMessageId }),
      });
    },

    async retryMessage(sessionId, messageId) {
      await json(`/v1/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/retry`, {
        method: "POST",
      });
    },

    async interrupt(sessionId) {
      const r = await json<{ aborted: boolean }>(`/v1/sessions/${sessionId}/interrupt`, { method: "POST" });
      return r.aborted;
    },

    async decideApproval(approvalId, decision) {
      await json(`/v1/approvals/${approvalId}/decide`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
    },

    async listApprovals(sessionId) {
      const body = await json<{ approvals: ApprovalView[] }>(`/v1/approvals?sessionId=${sessionId}`);
      return body.approvals;
    },

    async listPendingApprovals() {
      const body = await json<{ approvals: ApprovalSummary[] }>("/v1/approvals");
      return body.approvals;
    },

    async listApprovalHistory(limit = 50) {
      const body = await json<{ approvals: ApprovalSummary[] }>(`/v1/approvals/history?limit=${limit}`);
      return body.approvals;
    },

    async listGrants() {
      const body = await json<{ grants: GrantSummary[] }>("/v1/grants");
      return body.grants;
    },

    async revokeGrant(fingerprint) {
      // 指纹是宿主生成的，不保证路径安全，拼进 URL 前先编码
      const body = await json<{ revoked: boolean }>(`/v1/grants/${encodeURIComponent(fingerprint)}`, {
        method: "DELETE",
      });
      return body.revoked;
    },

    getPermissionSettings: () => json<PermissionSettings>("/v1/settings/permission"),

    setGlobalPermission: (global) =>
      json<PermissionSettings>("/v1/settings/permission", {
        method: "PUT",
        body: JSON.stringify({ global }),
      }),

    getModelSettings: () => json<ModelSettings>("/v1/settings/model"),

    getContextSettings: () => json<ContextSettings>("/v1/settings/context"),

    setContextSettings: (settings) =>
      json<ContextSettings>("/v1/settings/context", {
        method: "PUT",
        body: JSON.stringify(typeof settings === "boolean" ? { compactionEnabled: settings } : settings),
      }),

    async listSkills(agentId) {
      const query = agentId === undefined ? "" : `?agentId=${encodeURIComponent(agentId)}`;
      const body = await json<{ skills: SkillSummary[] }>(`/v1/skills${query}`);
      return body.skills;
    },

    async getSkill(id) {
      const body = await json<SkillDetail>(`/v1/skills/${encodeURIComponent(id)}`);
      return body;
    },

    async enableSkill(id, agentId) {
      const body = await json<{ enabled: boolean }>(`/v1/skills/${encodeURIComponent(id)}/enable`, {
        method: "POST",
        body: JSON.stringify({ agentId, enabled: true }),
      });
      return body.enabled;
    },

    async disableSkill(id, agentId) {
      const query = new URLSearchParams({ agentId });
      await noContent(`/v1/skills/${encodeURIComponent(id)}/enable?${query.toString()}`, { method: "DELETE" });
    },

    async removeSkill(id) {
      await noContent(`/v1/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
    },

    async importSkill(files) {
      return await json<SkillSummary>("/v1/skills/import", {
        method: "POST",
        body: JSON.stringify({ files }),
      });
    },

    updateCompactionSummary: (sessionId, partId, summary) =>
      json<CompactionPayload>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/parts/${encodeURIComponent(partId)}/compaction`,
        { method: "PUT", body: JSON.stringify({ summary }) },
      ),

  // ── 多网关 ────────────────────────────────────────────────
  // 列表里只有尾号，没有明文；密钥只在宿主进程里出现（《05》§3）
  listProviders: () => json<ProviderList>("/v1/settings/providers"),

  createProvider: async (input) => {
    const body = await json<{ provider: ProviderSettings }>("/v1/settings/providers", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return body.provider;
  },

  updateProvider: async (providerId, input) => {
    const body = await json<{ provider: ProviderSettings }>(
      `/v1/settings/providers/${encodeURIComponent(providerId)}`,
      { method: "PATCH", body: JSON.stringify(input) },
    );
    return body.provider;
  },

  removeProvider: async (providerId) => {
    const body = await json<{ removed: boolean }>(
      `/v1/settings/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" },
    );
    return body.removed;
  },

  setDefaultProvider: (providerId) =>
    json<ProviderList>(`/v1/settings/providers/${encodeURIComponent(providerId)}/default`, {
      method: "POST",
    }),

  testProvider: (providerId) =>
    json<ModelTestResult>(
      // 不传网关 = 测默认网关：老接口本来就是干这个的，别再拿字符串 "default" 冒充 id
      providerId === null
        ? "/v1/settings/model/test"
        : `/v1/settings/providers/${encodeURIComponent(providerId)}/test`,
      { method: "POST" },
    ),

  listProviderModels: (providerId, refresh = false) =>
    json<ProviderModels>(
      `/v1/settings/providers/${encodeURIComponent(providerId)}/models${refresh ? "?refresh=1" : ""}`,
    ),

    // 生图：另一份网关配置，与上面这些对话网关互不影响
    getImageSettings: () => json<ImageSettings>("/v1/settings/image"),

    saveImageSettings: (input) =>
      json<ImageSettings>("/v1/settings/image", { method: "PUT", body: JSON.stringify(input) }),

    getImageStorage: () => json<ImageStorage>("/v1/images/storage"),

    pruneImages: () => json<ImagePruneResult>("/v1/images/prune", { method: "POST" }),

    saveModelSettings: (input) =>
      json<ModelSettings>("/v1/settings/model", { method: "PUT", body: JSON.stringify(input) }),

    testModel: () => json<ModelTestResult>("/v1/settings/model/test", { method: "POST" }),

    subscribe(onEvent, onError, onOpen) {
      const controller = new AbortController();
      // 组件卸载时会主动 abort；那种情况不是"断线"，不能弹错、也不能再重连。
      // 光看 signal.aborted 不够：对端先关流、我们后 abort 时两者难以区分，所以单记一个标志位。
      let closedByUs = false;
      /** 已解析成功事件的最高 seq，重连时当 last-event-id 用；没收到过就是 null（不带这个头） */
      let lastEventId: number | null = null;
      /** 上一个连接的宿主实例 id，用来判断"重启没重启"；null = 还没见过 */
      let lastInstanceId: string | null = null;
      /**
       * 本次断开已经报过错了。重试期间每失败一次就调一次 onError，用户会以为断了 N 次，
       * 所以按"一次断开"报一次；连接重新建立（onOpen）之后才允许报下一次。
       */
      let downReported = false;
      /** 连续重连次数（连上即归零），只用来算退避 */
      let attempt = 0;

      /** 退避等待，但能被 unsubscribe 立即打断：卸载后不该再空等最多 15 秒才退场 */
      function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
          const timer = setTimeout(finish, ms);
          function finish(): void {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", finish);
            resolve();
          }
          controller.signal.addEventListener("abort", finish, { once: true });
        });
      }

      void (async () => {
        /** 本次连接的空闲检查定时器；断开/结束时必须清掉，否则会攒一堆 */
        let idleCheck: ReturnType<typeof setInterval> | undefined;
        /**
         * 现在这条连接还有效吗。
         *
         * 探测是异步的，回来时连接可能已经断了、甚至已经换了下一条；那一下的结果
         * 不能再拿旧连接去判，更不能对旧 reader 动手。放在这一层是因为 finally
         * 要清它，而 finally 在 try 的块作用域外面。
         */
        let live = false;

        // 用 for + 循环内判退：订阅一旦结束就该立刻退出，
        // 而 closedByUs 只在 return 之前被改，写成 while 条件 lint 会以为它是死循环
        for (;;) {
          if (closedByUs) return;
          let failure: string | null = null;

          try {
            const res = await fetch(`${origin}/v1/events`, {
              headers: {
                authorization: `Bearer ${token}`,
                // 没收到过事件就不带：带 "0" 会被宿主当成"客户端已经知道 0"，从头回放一遍
                ...(lastEventId === null ? {} : { "last-event-id": String(lastEventId) }),
              },
              signal: controller.signal,
            });
            if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
            // 真 fetch 因 abort 会直接 reject；桩和竞态下可能先返回，这里再兜一次"已经退订了"
            if (closedByUs) return;

            // 连上了：退避归零、这一次的断开重新有资格报错。
            // 稳定连接之后的一次抖动仍从 1s 起算（同 EventSource）。
            attempt = 0;
            downReported = false;
            // onOpen 必须等首帧：实例 id 在那一帧里，不知道它就判断不了"宿主重启没重启"
            let openNotified = false;

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            // 看门狗 + 静默探测。lastChunkAt 只由真收到的字节推进（30 秒兜底读它），
            // lastAliveAt 由字节或探测成功推进（决定下一次什么时候探）。两者不能合并：
            // 探测成功不该续 30 秒兜底的命，否则"读不动但 HTTP 还通"的连接永远等不到兜底。
            live = true;
            let lastChunkAt = Date.now();
            let lastAliveAt = lastChunkAt;
            let probing = false;

            // 探一次 /v1/health：超时、断网、宿主没起来都算"这一下没探通"
            const probeHealth = async (startedAt: number): Promise<void> => {
              let ok = false;
              try {
                const probe = await fetch(`${origin}/v1/health`, {
                  headers: { authorization: `Bearer ${token}` },
                  // 1.5 秒超时；退订时（controller 被 abort）一起停
                  signal: AbortSignal.any([controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
                });
                ok = probe.ok;
              } catch {
                ok = false;
              }
              probing = false;
              if (closedByUs || !live) return;
              const decision = classifyProbe({ ok, startedAt, finishedAt: Date.now(), lastByteAt: lastAliveAt });
              lastAliveAt = decision.aliveAt;
              if (decision.verdict !== "down") return;
              if (import.meta.env.DEV) console.warn("[hibot] 健康探测不通，判定断线");
              // 和心跳超时同一条路：cancel() 后主循环照常报错、退避、重连
              void reader.cancel("health probe failed");
            };

            idleCheck = setInterval(() => {
              const now = Date.now();
              // 兜底：探测都探不出来的时候，30 秒读超时还在
              if (now - lastChunkAt > HEARTBEAT_TIMEOUT_MS) {
                void reader.cancel("heartbeat timeout");
                return;
              }
              if (
                !shouldProbe({
                  lastAliveAt,
                  now,
                  intervalMs: PROBE_INTERVAL_MS,
                  inflight: probing,
                  // 单测跑在 node 里（没有 document），那里也没有窗口可见性可言
                  hidden: typeof document === "undefined" ? false : document.hidden,
                })
              ) {
                return;
              }
              probing = true;
              void probeHealth(now);
            }, WATCHDOG_TICK_MS);

            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              lastChunkAt = Date.now();
              lastAliveAt = lastChunkAt;
              buffer += decoder.decode(value, { stream: true });

              let boundary = /\r?\n\r?\n/.exec(buffer);
              while (boundary !== null) {
                const raw = buffer.slice(0, boundary.index);
                // 按实际命中长度切：CRLF 帧的分隔符是两个字节的 \r\n，写死 +2 会留下残片
                buffer = buffer.slice(boundary.index + boundary[0].length);

                // 首帧决定这次连接是不是"宿主重启过"：实例 id 变了，seq 会从 1 重新计数。
                // 必须在这里把续传位置清掉——留着旧实例的进度，重连时等于告诉新宿主
                // "我已经看到第 9 条了"，它会跳过自己第 1 条起的全部事件。
                if (!openNotified) {
                  openNotified = true;
                  const instanceId = instanceIdOf(raw);
                  const restarted =
                    instanceId !== null && lastInstanceId !== null && instanceId !== lastInstanceId;
                  if (instanceId !== null) lastInstanceId = instanceId;
                  if (restarted) lastEventId = null;
                  onOpen?.({ restarted });
                }

                const data = raw
                  .split(/\r?\n/)
                  .filter((l) => l.startsWith("data:"))
                  .map((l) => l.slice(5).trimStart())
                  .join("\n");

                if (data) {
                  // 入口数据必须过同一份契约：旧宿主 + 新 UI 的字段错位要在这里被挡住，
                  // 而不是让 undefined 一路流到渲染器里。校验器是手写的（见 ./event-parse.ts），
                  // 协议那边的 zod schema 仍归宿主持有，两边靠 event-parse.spec.ts 对表。
                  const event = parseDomainEvent(safeJson(data));
                  if (event !== null) {
                    // 只记解析成功事件的 seq：坏帧的 seq 不可信，拿它续传会跳过真事件
                    lastEventId = event.seq;
                    onEvent(event);
                  } else if (import.meta.env.DEV) {
                    // 手写校验器只给"过没过"，没有字段路径可打；帧头足够定位是哪一条
                    console.warn("[hibot] 丢弃不合契约的事件帧", data.slice(0, 200));
                  }
                }
                boundary = /\r?\n\r?\n/.exec(buffer);
              }
            }
          } catch (error) {
            // 主动退订时 fetch/reader 会以 AbortError 结束，那不是断线
            if (closedByUs) return;
            failure = error instanceof Error ? error.message : String(error);
          } finally {
            // 这次连接到此为止：还在飞的探测回来之后不许再动 reader（它可能已经被下一条连接接手）
            live = false;
            if (idleCheck !== undefined) {
              clearInterval(idleCheck);
              idleCheck = undefined;
            }
          }

          // 走到这里 = 本次连接结束（读到流尾，或 fetch 抛错）。以前这里只报一句"已断开"就把
          // 界面留在离线态，用户得重启应用才能恢复；现在重连，但状态仍要先如实变回离线。
          if (closedByUs) return;

          if (!downReported) {
            downReported = true;
            // 具体原因（ECONNREFUSED / HTTP 502）给开发控制台：气泡里的红字只给结论，
            // 把 "Failed to fetch" 糊上去等于没说。
            if (import.meta.env.DEV) console.warn("[hibot] 事件流断开，准备重连", failure ?? "对端关闭了连接");
            onError("连接已断开，正在自动重连…");
          }

          await sleep(reconnectDelayMs(attempt));
          attempt += 1;
        }
      })();

      return () => {
        closedByUs = true;
        controller.abort();
      };
    },
  };
}
