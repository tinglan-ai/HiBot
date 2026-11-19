import { z } from "zod";
import { AgentAvatarRef } from "./avatars.js";

/**
 * Bot（Agent）。产品上叫"同事"，数据上就是一个有人格、有模型、有权限的身份。
 *
 * 会话挂在 Bot 下面：同一句话问同一个 Bot，比"一个没有名字的对话框"有意义得多。
 */
export const AgentSummary = z.object({
  id: z.string(),
  name: z.string(),
  /** emoji 兜底；老 Bot 与没挑过头像的 Bot 都靠它 */
  emoji: z.string(),
  /** 头像引用；null = 继续用 emoji（老 Bot 升级后都是 null，行为不变） */
  avatar: AgentAvatarRef.nullable(),
  /** 人格描述，会拼进系统提示。空字符串表示"就按默认的来" */
  persona: z.string(),
  /** 覆盖全局配置的模型名；null = 用设置里那个 */
  model: z.string().nullable(),
  /** 用哪个网关；null = 设置里的默认网关（老 Bot 升级后都是 null，行为不变） */
  providerId: z.string().nullable(),
  tier: z.enum(["readonly", "workspace", "full"]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /** 这个 Bot 最近一个会话；没有会话为 null */
  sessionId: z.string().nullable(),
  /** 最近活跃时间（最近会话的 updatedAt）；没有会话为 null */
  lastActiveAt: z.number().int().nullable(),
  /**
   * 归档时间。非空 = 已收进「已归档」，正常列表里不出现。
   *
   * 可选而不是必填：创建/更新接口返回的对象不必为了一个字段全部重构成 null，
   * 只有归档列表（GET /v1/agents/archived）会带上它。
   */
  archivedAt: z.number().int().nullable().optional(),
});
export type AgentSummary = z.infer<typeof AgentSummary>;

export const CreateAgentInput = z.object({
  // 先 trim 再判长度：全是空格的名字等于没名字，但它能通过 min(1)
  name: z.string().trim().min(1).max(40),
  emoji: z.string().min(1).max(8).optional(),
  /** 新建时可以不给（null / 省略都行）；显式给 null 表示"先用 emoji" */
  avatar: AgentAvatarRef.nullable().optional(),
  persona: z.string().max(4000).optional(),
  model: z.string().max(200).optional(),
  providerId: z.string().max(100).nullable().optional(),
  tier: z.enum(["readonly", "workspace", "full"]).optional(),
});
export type CreateAgentInput = z.infer<typeof CreateAgentInput>;

/**
 * 人格的一个历史版本。
 *
 * 改人格就是改"这个同事是谁"：用户会想"上周它明明说话更直接"。
 * 每次保存人格留一版，最近 20 版可回滚。回滚不新增版本——它只是重新选中其中一版，
 * 再记一条会让历史里出现两个一模一样的条目。
 */
export const PersonaVersion = z.object({
  id: z.number().int(),
  agentId: z.string(),
  persona: z.string(),
  createdAt: z.number().int(),
});
export type PersonaVersion = z.infer<typeof PersonaVersion>;

/** 回滚到某一版。versionId 必须属于这个 Bot（宿主会校验）。 */
export const RollbackPersonaInput = z.object({
  versionId: z.number().int().positive(),
  /**
   * 客户端看到的那一版 updatedAt。带上它时宿主做乐观并发校验：
   * 数据在别处已经变过就拒绝，避免把刚设置的人格/名字悄悄覆盖回去。
   */
  // 老库的默认 Bot updated_at 就是 0：0 是合法时间戳，不能按正数拒掉
  expectedUpdatedAt: z.number().int().nonnegative().optional(),
});
export type RollbackPersonaInput = z.infer<typeof RollbackPersonaInput>;

/** 局部更新：只改传了的字段。改名时旧的改名不生效（unique index 会拒绝重名）。 */
export const UpdateAgentInput = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  emoji: z.string().min(1).max(8).optional(),
  /** null = 换回 emoji；省略 = 不改 */
  avatar: AgentAvatarRef.nullable().optional(),
  persona: z.string().max(4000).optional(),
  model: z.string().max(200).nullable().optional(),
  /** null = 退回默认网关。和 model 一样，显式置 null 与"没传"是两件事 */
  providerId: z.string().max(100).nullable().optional(),
  tier: z.enum(["readonly", "workspace", "full"]).optional(),
  /**
   * 客户端开始编辑时看到的 updatedAt。带上它时宿主做乐观并发校验：
   * 期间别处改过就返回 409，别让最后一次保存把别人的修改无声盖掉。
   */
  // 老库的默认 Bot updated_at 就是 0：0 是合法时间戳，不能按正数拒掉
  expectedUpdatedAt: z.number().int().nonnegative().optional(),
});
export type UpdateAgentInput = z.infer<typeof UpdateAgentInput>;

/**
 * 权限现状：宿主全局档位，以及因此产生的「上限」。
 *
 * 为什么必须把它暴露出来：Bot 设置里能选「完全」，但生效档位取「全局」与「Bot」中更严的那个
 * （app.ts effectiveTier）。默认全局是「工作区」，于是用户选了「完全」什么都不会变，
 * 而界面上一个字都不提——那是对用户撒谎。有了 ceiling，表单就能说清"选它不会生效，上限是工作区"。
 *
 * global 与 ceiling 今天恒等（全局档位就是硬上限），分开是因为语义不同：
 * global 是"宿主配的档"，ceiling 是"这只 Bot 实际能到哪"，界面只该读后者。
 */
export const PermissionSettings = z.object({
  global: z.enum(["readonly", "workspace", "full"]),
  ceiling: z.enum(["readonly", "workspace", "full"]),
});
export type PermissionSettings = z.infer<typeof PermissionSettings>;

/**
 * 工具 → 中文动作词。
 *
 * 宿主（审批卡标题）与渲染器（工具卡标题）必须是同一份词表：分头写两份的结果已经见过——
 * 审批卡上写着 `delete_path：keep.txt`，旁边聊天流里的工具卡写着「删除 · keep.txt」，
 * 同一件事在两个地方叫两个名字，用户得先学会两套黑话。
 *
 * 放在 protocol：两端都要用，谁都不该依赖对方的包。渲染器的 tool-card 下一轮改成 import 这里
 * （本轮不动它——它不在本支线的文件范围里）。
 */
export const TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  read_file: "读文件",
  list_dir: "看目录",
  read_process_output: "读输出",
  write_file: "写文件",
  edit_file: "改文件",
  delete_path: "删除",
  run_command: "运行命令",
  kill_process: "结束进程",
  search_files: "搜索文件",
  request_tools: "申请工具",
};

/** 没登记的工具（插件、自定义）给通用动词，不猜它在干什么。 */
const DEFAULT_ACTION_LABEL = "调用工具";

export function toolActionLabel(toolName: string): string {
  return TOOL_ACTION_LABELS[toolName] ?? DEFAULT_ACTION_LABEL;
}

/**
 * 工具 → 类别名词（"删除"、"命令"）。审批中心的合并卡标题用它：「3 个同类操作 · 删除」。
 *
 * 和上面那份动词表是**两个词性、一份词源**：审批卡要说"它要做什么"（「删除 · build」），
 * 合并卡要说"这是哪一类事"（「3 个同类操作 · 删除」）。词性不同不能共用一条字符串，
 * 但账本只能有一本——分头写两份的结果已经见过：delete_path 一处叫「删除」、
 * 另一处叫「删掉」，用户以为在说两件事。
 *
 * 与 TOOL_ACTION_LABELS 的措辞差异是刻意保留的，别顺手"统一"：
 * search_files 的动作是「搜索文件」，塞进合并卡标题会变成「3 个同类操作 · 搜索文件」，
 * 比「· 找文件」长一截，窄面板里标题会被挤断。
 */
const TOOL_NOUNS: Readonly<Record<string, string>> = {
  delete_path: "删除",
  run_command: "命令",
  write_file: "写文件",
  edit_file: "改文件",
  read_file: "读文件",
  list_dir: "看目录",
  search_files: "找文件",
};

/**
 * 没登记名词的工具给通用类别。
 *
 * 导出它是因为调用方要区分"查到了"和"没查到"：合并卡对没查到的工具还会再试一次
 * 描述前缀，把兜底词写死在两处就是又一次可漂移的复制。
 */
export const UNKNOWN_TOOL_NOUN = "操作";

export function toolNoun(toolName: string): string {
  return TOOL_NOUNS[toolName] ?? UNKNOWN_TOOL_NOUN;
}

/** 标题上限：再长就会换行盖住"允许"按钮，用户反而看不见那个要点的东西。 */
const MAX_DESCRIPTION_CHARS = 400;

/**
 * 从参数里挑出"它要动什么"。
 *
 * run_command 取命令文本本身（它的工作目录由审批卡单独一行显示，标题里塞两个目标谁都读不清）；
 * 其余工具取 path / cwd。取不到就只给动作——不编造一个看不出真假的目标。
 */
function toolTarget(toolName: string, args: Record<string, unknown>): string | null {
  for (const key of toolName === "run_command" ? ["command"] : ["path", "cwd"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

/**
 * 「动作 · 目标」的一句话描述。审批卡标题与工具卡标题都该用它。
 *
 * 递归删除单独给一个动词：删一个文件和删掉一整棵目录的后果差一个数量级，
 * 用户点开卡片正是来核对这个区别的，标题写成一模一样等于把差异藏了。
 */
export function describeToolCall(toolName: string, args: unknown): string {
  // as: 参数来自模型，形状不可信；不是对象就当作没有参数，别让一张审批卡因为坏 JSON 变成空白
  const record =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  const action =
    toolName === "delete_path" && record["recursive"] === true ? "递归删除" : toolActionLabel(toolName);
  const target = toolTarget(toolName, record);
  const text = target === null ? action : `${action} · ${target}`;
  return text.length > MAX_DESCRIPTION_CHARS ? text.slice(0, MAX_DESCRIPTION_CHARS) : text;
}

