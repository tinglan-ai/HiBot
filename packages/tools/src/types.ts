import type { z } from "zod";

/** 权限档位。顺序即强度，比较用 rank。 */
export const TIERS = ["readonly", "workspace", "full"] as const;
export type PermissionTier = (typeof TIERS)[number];

export function tierRank(t: PermissionTier): number {
  return TIERS.indexOf(t);
}

/** 能力位。工具声明它需要什么，权限判定逐位比对（《10-架构/04》§3.1）。 */
export type Capability =
  | "fs.read"
  | "fs.list"
  | "fs.write"
  | "proc.exec"
  | "net.outbound"
  | "ui.clipboard"
  /** 读屏幕上的控件树与窗口列表（只读，ADR-0009 的 CU-1） */
  | "ui.inspect"
  /** 操作别人的界面：点控件、填输入框（ADR-0009 的 CU-2） */
  | "ui.control"
  | "ui.screenshot"
  | "ui.notify"
  | "mem.write"
  | "secret.read";

/**
 * 工具分组：按需投喂按组挑子集（《10-架构/04》§2.15）。
 *
 * 不按"危险程度"或"输出大小"分，因为分组的唯一用途是决定这一轮给不给它；
 * 同一组的工具在模型眼里是同一类活，必须一起出现才可用。
 */
export type ToolGroup =
  | "read"
  | "write"
  | "exec"
  | "jobs"
  | "search"
  | "meta"
  | "screen"
  | "memory"
  /** 生图。单独一组：它要花钱，只能在用户真的说了"画一张"的那一轮出现 */
  | "image"
  /**
   * 联网（搜索 / 抓网页）。
   *
   * 单独一组而不是并进 search：search 组里是"在工作区里搜代码"，
   * 与"去外网搜"是两件不同的事——用户说"搜一下这个函数在哪"不该把出网工具摆到模型面前。
   */
  | "web";

/** 档位 → 允许的能力位。硬编码常量，不做成配置——配置化的权限矩阵必然被改错。 */
const READONLY_CAPS: ReadonlySet<Capability> = new Set(["fs.read", "fs.list", "ui.notify", "ui.inspect"]);
const WORKSPACE_CAPS: ReadonlySet<Capability> = new Set([
  ...READONLY_CAPS,
  "fs.write",
  "proc.exec",
  "net.outbound",
  "mem.write",
  // 动别人的界面：默认档位就能用，但每一条都要用户点一次头（decide.ts 的 CONTROL_TOOLS）。
  // 没放进 full 档是刻意的：为了"点一下按钮"逼用户升到"完全"，等于顺手把 secret.read 也打开了。
  "ui.control",
]);
const FULL_CAPS: ReadonlySet<Capability> = new Set([
  ...WORKSPACE_CAPS,
  "ui.clipboard",
  "ui.screenshot",
  "secret.read",
]);

export const TIER_CAPS: Record<PermissionTier, ReadonlySet<Capability>> = {
  readonly: READONLY_CAPS,
  workspace: WORKSPACE_CAPS,
  full: FULL_CAPS,
};

export interface ToolResult {
  /** 回填给模型的内容，已按 outputBudgetChars 截断 */
  content: string;
  /** 有副作用的结构化描述，给 UI 与审计看，不给模型 */
  meta?: {
    filesChanged?: string[];
    exitCode?: number;
    durationMs?: number;
    totalChars?: number;
    /**
     * run_command 转后台时带上 job id。
     *
     * 不要从 content 里正则抠：模型可见文案随时会改，而且改文案不该悄悄
     * 让任务中心丢记录。结构化字段是宿主落 task_runs 的唯一依据。
     */
    jobId?: string;
  };
  isError?: boolean;
  retryable?: boolean;
  truncated?: boolean;
}

export type JobStatus = "running" | "exited" | "killed" | "timedOut";

export interface JobSnapshot {
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  status: JobStatus;
  exitCode: number | null;
  outputChars: number;
  /** 累计输出字节数（UTF-8）。任务台账用它回答"产生了多少输出" */
  outputBytes: number;
  truncated: boolean;
}

export interface JobRead {
  snapshot: JobSnapshot;
  /** 从请求的 offset 开始的增量 */
  chunk: string;
  nextOffset: number;
}

/**
 * 后台命令服务。
 *
 * 为什么由宿主注入而不是工具自己 new 一个：进程的生命周期必须和宿主一致——
 * 宿主关掉时要把还挂着的命令全杀掉，工具层做不到这件事（它不知道应用什么时候关）。
 */
export interface JobService {
  start(input: { command: string; cwd: string; timeoutMs?: number }): JobSnapshot;
  get(id: string): JobSnapshot | null;
  read(id: string, offset?: number): JobRead | null;
  kill(id: string): boolean;
  list(): JobSnapshot[];
  stopAll(): void;
  /**
   * 订阅"任务进入终态"。回调只在第一次 status 落定时触发一次。
   *
   * 宿主拿它把 task_runs 从 running 改成 done/failed/killed；
   * 让宿主轮询或者从 read() 反推都会漏掉"用户没打开面板"的那段时间。
   */
  onSettled(listener: (snapshot: JobSnapshot) => void): () => void;
}

/**
 * 记忆的能力面（《10-架构/03》§5）。
 *
 * 由宿主注入而不是工具自己去读文件：记忆是按 Bot 分的（每个同事记得的东西不一样），
 * 而工具只知道自己被谁调用过。宿主那边有一份 `createMemoryService`，
 * 它按 agentId 绑好一个 handle 传进来，工具就不用关心"我是谁的记忆"。
 */
export type MemoryCategoryName = "fact" | "preference" | "project" | "lesson" | "other";

export interface MemoryHandle {
  /**
   * 记一条。
   *
   * 两种"没写"与两种"写了"都在返回值里说清楚，**是一个可辨识联合**：
   * 不先判 `blocked` 就取 `deduped`，TypeScript 会直接拦下来——这条闸不能靠自觉。
   *
   * - `blocked: true` → **一个字都没写**：内容像密钥（判据见宿主的 secret-scan）。
   *   `reason` 是给模型看的原话，工具层必须原样转达，并让模型知道这次没记成；
   * - 内容完全一样 → `deduped: true`，不重复写；
   * - `conflictsWith` → "像但不等"的已有条目（《10-架构/03》§5.4）：照写，只把相似的旧条目报回去。
   */
  append(input: { content: string; category?: MemoryCategoryName; pinned?: boolean }):
    | { blocked: true; reason: string; total: number }
    | { blocked?: false; deduped: boolean; total: number; conflictsWith?: readonly string[] };
  /** 删一条（按内容精确匹配） */
  remove(content: string): { removed: boolean; total: number };
  count(): number;
  /** 全部条目（灌给模型看） */
  list(): Array<{ content: string; category: MemoryCategoryName; pinned: boolean; updatedAt: number }>;
}

export interface SkillToolHandle {
  read(name: string, path?: string): string;
}

/**
 * 「这一轮改了什么」的快照入口（B0 文件历史）。
 *
 * 由宿主注入并已绑好存储与工作区：工具不知道备份存在哪个目录、也不知道撤销怎么回放，
 * 它只需要在动手之前叫一声。返回的那句话会被原样贴进工具结果——备份失败、
 * 或者"这类文件根本备份不了"，必须让模型看见；否则用户会以为改错了还能撤销。
 *
 * 没有它、或没有 runId 时，写工具退回按时间戳的旧备份：老调用方不能因为
 * "不在某一轮里"就失去备份。
 */
export interface FileSnapshots {
  /** 改之前调一次。同一轮同一文件重复调只记第一次。note 为空串表示没什么要说的 */
  track(absPath: string, runId: string): { note: string };
}

/** 生图尺寸档。像素值由宿主换算（它才知道网关要什么格式） */
export type ImageSize = "1k" | "2k" | "4k";

/**
 * 生图能力。宿主实现真正的网关调用，工具只负责落盘与回话。
 *
 * 由宿主注入而不是工具自己去联网：地址、密钥、超时都在宿主那一侧，
 * 工具连"网关是谁"都不需要知道（也就没法把密钥读出来）。
 * 失败一律抛错，message 已经是给用户看的人话（哪一步不行、要不要等）。
 */
export interface ImageGenerator {
  /**
   * signal：用户点「停止」时要真的掐掉这次请求。
   *
   * 不传就等于"停了也照旧传完"：生图一张图要一两分钟，网关那边既花了钱、
   * 本地又白等——用户看到的却是"已停止"。
   */
  generate(input: { prompt: string; size: ImageSize; signal?: AbortSignal }): Promise<{ bytes: Buffer; path?: string }>;
}

export interface ToolContext {
  /** 工作区根。所有相对路径以此为基准，越界要审批 */
  workspaceRoot: string;
  /** 当前生效的档位快照，运行中不变 */
  tier: PermissionTier;
  signal: AbortSignal;
  /**
   * 本次调用已由用户批准越过工作区边界。
   *
   * 只有 full 档、且审批流程真的拿到用户同意时才由宿主置 true；
   * workspace / readonly 档永远不会带这个标记。工具层据此放行工作区外路径，
   * 默认（不传）仍然按工作区边界硬拒绝。
   */
  outsideApproved?: boolean;
  /** 后台命令服务。没有它时 run_command 只能同步跑（测试里可以省略） */
  jobs?: JobService;
  /** 这个 Bot 的记忆。没有它时记忆类工具直接报"宿主没提供"，不假装写成功 */
  memory?: MemoryHandle;
  /** Skills enabled for the current Bot only. */
  skills?: SkillToolHandle;
  /**
   * 这一轮的标识（B0）。没有它 = 不在某一轮里（老调用方、单测），写工具退回旧备份。
   *
   * 与 fileSnapshots 同时给、缺一不可：只有 runId 却没有快照入口，说明宿主接线漏了，
   * 这时照样走旧备份比"悄悄不备"安全。
   */
  runId?: string;
  /** 这一轮的文件快照入口（B0），与 runId 配套 */
  fileSnapshots?: FileSnapshots;
  /** 生图。没有它时生图工具直接报"宿主没提供"，不假装画了一张 */
  images?: ImageGenerator;
}

export interface ToolDefinition<TInput = unknown> {
  /** 全局唯一名，内置工具用 snake_case */
  name: string;
  /** 给模型看的描述：写"什么时候用它"，不是"它是什么" */
  description: string;
  /** 参数 schema。同时用于：模型侧 JSON Schema、执行前校验、审批指纹 */
  inputSchema: z.ZodType<TInput>;
  capabilities: readonly Capability[];
  /**
   * 所属分组。按需投喂据此决定这一轮投不投它（《10-架构/04》§2.15）。
   *
   * 必填不是为了好看：漏填的工具会在没有关键词的 turn 里彻底消失，
   * 而模型看不出"少了一个工具"，只会绕路或者放弃——这种 bug 只能靠编译期拦住。
   */
  groups: readonly ToolGroup[];
  /** 最低档位。低于此档直接 deny，连审批机会都没有 */
  minTier: PermissionTier;
  /** 超时毫秒。超时杀子进程树 */
  timeoutMs: number;
  /** 输出字符上限。*
   * ponytail: 文档写的是 outputBudgetTokens，这里用字符数——token 只能估，字符数是确定的。
   * 需要精确计费时换成 tokenizer。 */
  outputBudgetChars: number;
  execute(input: TInput, ctx: ToolContext): Promise<ToolResult>;
}

/** 工具层自己的错误：带给用户看的中文原因，不抛堆栈。 */
export class ToolError extends Error {
  constructor(
    readonly code:
      | "PATH_DENIED"
      | "PATH_OUTSIDE"
      | "NOT_FOUND"
      | "BAD_ARGS"
      | "TIMEOUT"
      | "CANCELED"
      /** 联网失败：连不上、超时、HTTP 错误码。retryable 由调用方决定 */
      | "NETWORK"
      /** 目标地址被拒（内网、回环、云元数据、非 http(s)）：不是网络问题，重试也没用 */
      | "BLOCKED",
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}
