/**
 * 数据导出 / 导入（M3「可靠」）。
 *
 * 本轮新建的接缝。导出包必须是"别的工具读得懂"的格式（A3 已拍板：Markdown + JSON），
 * 所以这里定义的形状要稳定、可版本化，且**不包含任何密钥明文**。
 */

/** 导出包的格式版本。读的时候版本不认识就拒绝，不要去猜字段 */
export const EXPORT_FORMAT_VERSION = 1;

/**
 * 单个导出包的大小上限（UTF-8 字节）。
 *
 * 导出不是备份工具：十几万条消息塞进一个 JSON，渲染器光是 JSON.parse 就会卡几秒，
 * 而用户真正想要的（搬走 Bot 和对话）从来用不到那个量级。超了就拒绝并说清楚，
 * 比给一个打不开的文件更诚实。
 */
export const EXPORT_MAX_BYTES = 50 * 1024 * 1024;

/**
 * 一张生图结果的上限（**解码后的 PNG 字节**，不是 base64 串的长度）。
 *
 * 8MB：网关回的是 1024~2048 边的 PNG，正常一张 1~3MB，8MB 已经是画幅极大或者
 * 根本不该是一张图的量级。超过就不带：带进去的结果是包大到别人打不开，而用户
 * 真正要的是"对话还在"，不是"那张 12MB 的图也在"。
 */
export const EXPORT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * 包里所有图片合计的上限（解码后的字节）。
 *
 * 40MB 而不是跟着 50MB 的包上限走：图片进包要 base64（4/3），40MB 的图编码后约 53MB，
 * 已经超过 EXPORT_MAX_BYTES——所以宿主打包时还会按"这个包还剩多少空间"再收一次，
 * 这里定义的是**硬上限**（导入端也按同一个数判）。
 */
export const EXPORT_MAX_IMAGE_TOTAL_BYTES = 40 * 1024 * 1024;

/**
 * 导出范围。
 *
 * - `full`：Bot、会话、消息、任务、审批历史、审计、用量，全都在
 * - `config`：只有配置（Bot 人格与档位、网关地址与模型名、ui 偏好），**不含会话历史**
 *
 * 两种范围都不含密钥：`full` 里连 keyId 都不带，导入到另一台机器必须重配密钥。
 */
export type ExportScope = "full" | "config";

export interface ExportRequest {
  scope: ExportScope;
}

/** 导出包里每张表的形状就是协议里已有的 DTO；这里只定义"包"本身 */
export interface ExportBundleMeta {
  formatVersion: number;
  scope: ExportScope;
  /** 导出时刻（毫秒） */
  exportedAt: number;
  /** 产出它的版本，便于导入端判断兼容 */
  appVersion: string;
  /** 各表行数，导入前给用户看"这一包有什么" */
  counts: Record<string, number>;
  /**
   * 给读包的人看的说明（含"包里没有密钥"这一句）。
   *
   * 写进包里而不是只写在界面上：包会被拷到另一台机器、被别人打开，
   * 那句"要重配密钥"必须跟着数据走，否则下次打开只剩一堆连不上网关的 Bot。
   */
  notes?: string[];
}

/**
 * 包里的一个网关。
 *
 * 只有地址、模型名与"是不是默认网关"：keyId、密钥尾号一律不导出——
 * 尾号也是密钥的一部分，四位数配合网关地址足以缩小爆破范围。
 */
export interface ExportProvider {
  name: string;
  baseURL: string;
  model: string;
  isDefault: boolean;
}

/**
 * 包里的一个 Bot。
 *
 * 不导出 id：id 只在这台机器上有效，导入端按**名字**判断"这个同事我是不是已经有了"。
 * 头像只导引用（`preset:` 内置 SVG 换台机器照样画得出来；`upload:` 的图不在包里，
 * 导入端会退回 emoji，免得变成一个裂图）。
 */
export interface ExportBot {
  name: string;
  emoji: string;
  avatar: string | null;
  persona: string;
  /** 覆盖模型名；null = 用网关里那个 */
  model: string | null;
  /** 用哪个网关。写名字而不是 id：id 换台机器就对不上了 */
  providerName: string | null;
  tier: "readonly" | "workspace" | "full";
  createdAt: number;
  updatedAt: number;
  /**
   * 这个同事记得的东西——记忆文件的**原文**（Markdown）。
   *
   * 为什么是原文而不是解析后的条目：导入端要能一字不差地还原，包括用户自己加的
   * 分组标题与手写备注。解析再重组会把它们吃掉，那就成了"导出时看着有、导回来少了"。
   *
   * 可选：老包没有这个字段；null/undefined 与空串都表示"这个同事没记什么"。
   */
  memory?: string | null;
}

/** 包里的一个会话。只带 Bot 名字，id 引用由 messages[].sessionId 表达 */
export interface ExportSession {
  id: string;
  /** 归属 Bot 的名字；导入端按名字找回本地 id */
  botName: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  /** 群聊参与者（含归属 Bot），按名字给 */
  participants: string[];
  /**
   * 群聊「未点名时谁回」。
   *
   * 可选：加这个字段之前导出的包没有它，导入端按产品默认 all 处理——
   * 不能因为一个缺省字段就拒掉整个旧包（加字段不升版本）。
   */
  replyPolicy?: "all" | "primary";
}

export interface ExportMessagePart {
  kind: "text" | "reasoning" | "tool_call" | "attachment" | "compaction";
  ordinal: number;
  content: string;
  createdAt: number;
}

/**
 * 包里的一张生图结果。
 *
 * 消息片段里只有一个引用（attachment 的 content 是
 * `{"kind":"image","url":"/v1/blobs/<sha256>"}`），真正的 PNG 在这台机器的
 * `<dataDir>/blobs-images/` 下。不带字节的话，换台机器导入后每张图都是裂的，
 * 而界面上不会有任何提示——用户会以为图还在。
 *
 * id 既是文件名也是校验和：导入端必须 `sha256(bytes) === id` 才落盘，
 * 否则包里就等于允许别人往图片目录里塞任意文件。
 */
export interface ExportImage {
  /** sha256(内容) 的 64 位小写 hex */
  id: string;
  /** PNG 原文的 base64（JSON 装不下二进制） */
  bytesBase64: string;
}

/**
 * 包里的消息。片段内联在消息里：
 * 拆成两张平表，别的工具读的时候还得自己 join，而导出包的价值就在于"打开就能读"。
 */
export interface ExportMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  seq: number;
  /** 群聊里这条回复的作者（名字）；用户/系统消息为 null */
  authorBotName: string | null;
  createdAt: number;
  completedAt: number | null;
  parts: ExportMessagePart[];
  /**
   * 这条回复是被哪位同事委派出来的；null / 缺省 = 不是委派。
   *
   * 用 Bot 名字而不是 id：id 换台机器就失效，名字是用户在界面上认得的锚。
   * 可选：老包没有这一项，按"没有委派"处理，不是坏包。
   */
  delegation?: { byBotName: string; reason: string } | null;
}

/**
 * 任务的一步（一次工具调用）。
 *
 * 不带 messageId：它是这台机器上的内部关联，换台机器导入时消息 id 可能被换成新的
 * （见 importBundle 里"id 撞了就新建"），照搬过去会指向另一条消息——记一个错的关联
 * 比不记更糟。步骤自己的 tool/label/status/耗时足以说明当时发生了什么。
 */
export interface ExportTaskStep {
  /** 同一任务内从 1 递增，导入端按它恢复顺序 */
  seq: number;
  toolName: string;
  label: string;
  status: "ok" | "error" | "denied";
  startedAt: number;
  finishedAt: number;
  note: string | null;
}

/**
 * 任务产出的一个文件。
 *
 * path 是**产出它的那台机器**上的绝对路径：导入后它只是"当时写了这个文件"的记录，
 * 换台机器那个位置通常什么都没有。不在这里做路径重写——猜一个不存在的路径更糟。
 */
export interface ExportTaskArtifact {
  path: string;
  bytes: number;
  createdAt: number;
}

/**
 * 后台任务台账。输出文本不在包里（那是 JobService 的内存缓冲，重启用不了），
 * 但任务行**会被导入**：步骤与产物要挂在它下面，没有任务行的话导入后点开详情是空的。
 * 步骤与产物内联在这里而不是另开两张平表：和 messages[].parts 同一个理由——
 * 打开包就能读出一件事从头到尾走了几步、留下了哪些文件，不用自己做 join。
 */
export interface ExportTaskRun {
  sessionId: string;
  botName: string | null;
  command: string;
  status: "running" | "done" | "failed" | "killed" | "interrupted";
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  outputBytes: number;
  /** 老包没有这两项：导入端按"空"处理，不是"坏了" */
  steps?: ExportTaskStep[];
  artifacts?: ExportTaskArtifact[];
}

/**
 * 审批历史。
 *
 * 不带 argsRaw：那是原始参数全文，里面可能有用户口令或一整条命令行里的 token。
 * argsPreview 在落库前就已经脱敏过，是这里唯一该带出来的参数信息。
 */
export interface ExportApproval {
  sessionId: string;
  botName: string | null;
  toolName: string;
  description: string;
  reason: string;
  argsPreview: string;
  status: string;
  createdAt: number;
  decidedAt: number | null;
}

/** 审计记录（工具调用的证据链）。同样只有脱敏后的 argsPreview */
export interface ExportAuditEntry {
  sessionId: string | null;
  messageId: string | null;
  toolName: string;
  argsPreview: string;
  verdict: "allow" | "ask" | "deny";
  outcome: "ok" | "error" | "denied" | "skipped";
  ruleId: string;
  durationMs: number | null;
  createdAt: number;
}

/**
 * 用量：按天聚合。
 *
 * 不导原始事件：一条事件的价值只在"当天一共多少"，而一年下来那是几十万行，
 * 会把包撑到 50MB 上限，换来的信息量与这张表完全一样。
 */
export interface ExportUsageDay {
  /** 本地日期 YYYY-MM-DD */
  day: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** 界面偏好（配置包里要带的"这台机器怎么用"） */
export interface ExportUiPrefs {
  closeToTray: boolean;
  launchAtLogin: boolean;
  rememberWindow: boolean;
  theme: "light" | "dark";
}

/**
 * 一个完整的导出包。
 *
 * `sessions` / `messages` / ... 只在 `scope === "full"` 时存在（config 包不带会话），
 * 所以它们是可选的：读包的人必须先看 meta.scope，而不是把 undefined 当空数组用。
 */
export interface ExportBundle {
  meta: ExportBundleMeta;
  /** 网关（只有地址与模型名）。导入端不写回配置：密钥得重配 */
  providers: ExportProvider[];
  bots: ExportBot[];
  ui: ExportUiPrefs | null;
  sessions?: ExportSession[];
  messages?: ExportMessage[];
  taskRuns?: ExportTaskRun[];
  approvals?: ExportApproval[];
  audit?: ExportAuditEntry[];
  usage?: ExportUsageDay[];
  /**
   * 生图结果（**只含被消息引用到的那些**：没被引用的 blob 是垃圾，不跟着数据搬）。
   *
   * 可选，且加它**不升 formatVersion**——和 taskRuns / replyPolicy / memory 同一条规矩：
   * - 老导入端逐字段读包，不认识的字段直接忽略，于是旧版 HiBot 拿到新包仍然是"图裂"，
   *   而不是整包被拒（用户至少还能把对话搬过去）；
   * - 新导入端拿到没有这一项的老包，按空处理，不是"包坏了"。
   *
   * 反方向（老包 vs 新包）才是必须升版本的那种情况，这里不是。
   */
  images?: ExportImage[];
}

export interface ImportResult {
  meta: ExportBundleMeta;
  /** 每张表实际写入的行数 */
  imported: Record<string, number>;
  /** 跳过的行数与原因（例如同名 Bot 已存在） */
  skipped: { table: string; reason: string; count: number }[];
  /**
   * 图片的落地结果：写了几张、跳了几张。
   *
   * 跳过绝不回 400——包里有一张坏图不该让整次导入失败（消息照旧进库，那张图裂着）。
   * 张数在这里，**原因在 skipped 里**（table 为 "images"，一行一类原因：
   * 坏 base64 / 哈希不符 / 超限 / 本地已有）。
   */
  images: { imported: number; skipped: number };
  /**
   * 写进来的任务产物条数：它们的 `path` 全是**导出那台机器**上的绝对路径。
   *
   * 导入端不去探测本地有没有那个文件——导入不该读用户的文件系统，而猜一个不存在的路径
   * 比不猜更糟。这个数字只用来让界面说一句"路径可能对不上"，不做任何重写。
   */
  artifactPathsFromOtherMachine: number;
}
