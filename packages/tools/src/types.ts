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
  | "ui.screenshot"
  | "ui.notify"
  | "mem.write"
  | "secret.read";

/** 档位 → 允许的能力位。硬编码常量，不做成配置——配置化的权限矩阵必然被改错。 */
const READONLY_CAPS: ReadonlySet<Capability> = new Set(["fs.read", "fs.list", "ui.notify"]);
const WORKSPACE_CAPS: ReadonlySet<Capability> = new Set([
  ...READONLY_CAPS,
  "fs.write",
  "proc.exec",
  "net.outbound",
  "mem.write",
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
}

export interface ToolContext {
  /** 工作区根。所有相对路径以此为基准，越界要审批 */
  workspaceRoot: string;
  /** 当前生效的档位快照，运行中不变 */
  tier: PermissionTier;
  signal: AbortSignal;
  /** 后台命令服务。没有它时 run_command 只能同步跑（测试里可以省略） */
  jobs?: JobService;
}

export interface ToolDefinition<TInput = unknown> {
  /** 全局唯一名，内置工具用 snake_case */
  name: string;
  /** 给模型看的描述：写"什么时候用它"，不是"它是什么" */
  description: string;
  /** 参数 schema。同时用于：模型侧 JSON Schema、执行前校验、审批指纹 */
  inputSchema: z.ZodType<TInput>;
  capabilities: readonly Capability[];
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
    readonly code: "PATH_DENIED" | "PATH_OUTSIDE" | "NOT_FOUND" | "BAD_ARGS" | "TIMEOUT" | "CANCELED",
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}
