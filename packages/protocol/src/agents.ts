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
 * 光说清还不够：说清"你改不动它"等于承认这台机器上没有出口。所以设置里另有一段「权限」
 * 能改 global（PUT /v1/settings/permission，立刻生效、不用重启），代价写在档位旁边。
 *
 * global 与 ceiling 今天恒等（全局档位就是硬上限），分开是因为语义不同：
 * global 是"宿主配的档"，ceiling 是"这只 Bot 实际能到哪"，界面只该读后者。
 */
export const PermissionSettings = z.object({
  global: z.enum(["readonly", "workspace", "full"]),
  ceiling: z.enum(["readonly", "workspace", "full"]),
  /**
   * 这个 global 从哪来：config = 用户在设置里自己设的（落 <HIBOT_HOME>/permission.json）；
   * default = 没设过，或者配置文件坏了退回了启动默认值。
   *
   * 为什么值得单独一个字段：这两件事的结果可能一模一样（都是工作区），但用户有权知道
   * "这是我要的"还是"这是它自己挑的"。少了它，界面只能说"当前档位"，说不清一半的真话。
   */
  source: z.enum(["config", "default"]),
});
export type PermissionSettings = z.infer<typeof PermissionSettings>;

/**
 * 改全局档位（宿主的硬上限）。
 *
 * 只认三个枚举值：这是安全边界，别的字符串一步都不许落进 permission.json。
 * 坏值虽然有"退回默认档"兜着，但兜底再稳也不如不让脏值进盘——
 * 一旦进了盘，用户下次看到的就是"我设的东西怎么自己没了"。
 */
export const SavePermissionInput = z.object({
  global: z.enum(["readonly", "workspace", "full"]),
});
export type SavePermissionInput = z.infer<typeof SavePermissionInput>;

/**
 * 工具词表与「动作 · 目标」描述搬到了 ./pure.ts：渲染器也要用它们，而这里 import 了 zod，
 * 留在这个文件里就等于让渲染器为首屏多带一份 zod。re-export 保持宿主侧 import 路径不变。
 */
export {
  describeToolCall,
  TOOL_ACTION_LABELS,
  toolActionLabel,
  toolNoun,
  UNKNOWN_TOOL_NOUN,
} from "./pure.js";
