import { z } from "zod";

/**
 * 长期记忆（《10-架构/03》§5）。
 *
 * **真相是一个 Markdown 文件**，不是数据库表。理由文档里写过，这里只强调一条：
 * 用户要能读、能改、能回滚。一个躺在 SQLite BLOB 里的记忆，用户看不见就纠正不了；
 * 存成一个 .md 文件，他能用记事本打开、能 git diff、能说"这条不对，删了"。
 *
 * 所以这一层没有任何"写库再同步文件"的双份真相：
 * 读 = 读文件，写 = 写文件，版本 = 每次写之前留一份快照。
 */

/** 记忆分类。注入时按分类决定要不要带上（pinned 一定带）。 */
export const MemoryCategory = z.enum(["fact", "preference", "project", "lesson", "other"]);
export type MemoryCategory = z.infer<typeof MemoryCategory>;

/**
 * 分类的中文名在 `./pure.ts`：渲染器要用它，而这里带了 zod。
 * 从纯入口 re-export 一份，让宿主侧只 import 这一个文件也能拿到。
 */
export { MEMORY_CATEGORY_LABEL } from "./pure.js";

/**
 * 一条记忆。
 *
 * `content` 是一行正文（文件里就是列表的一项）。多行记忆拆成多条——
 * 一条记忆只讲一件事，注入和删除才能各走各的。
 */
export const MemoryEntry = z.object({
  content: z.string(),
  category: MemoryCategory,
  /** 重要：每次注入都带上。用户可以在文件里把它标上 */
  pinned: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /**
   * 和同文件里另一条「像但不等」（§5.4 冲突区间）→ 面板上标出来等用户拍板。
   *
   * **算出来的，不写进文件**：用户手改了正文，标记下次读就该跟着变；
   * 存进 Markdown 会让它和正文脱节，而且用户打开文件会看见自己的记忆里多出一段不认识的语法。
   */
  conflicting: z.boolean().optional(),
  /**
   * **像密钥**（A1）：正文命中了 secret-scan 的判据，别把它留在注入上下文里。
   *
   * 与 conflicting 同一套做法：**算出来的，不写进文件**。宿主只标记、不替用户删数据，
   * 面板上标红并给一个删除入口，删不删由用户决定（用户自己写进记事本的那一份同理）。
   */
  secret: z.boolean().optional(),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;
export const MemorySearchEntry = MemoryEntry.extend({ score: z.number() });
export const MemorySearchResponse = z.object({ entries: z.array(MemorySearchEntry) });

/**
 * 一个 Bot 的记忆全貌。
 *
 * `markdown` 是文件原文——界面上"直接编辑"改的就是它，改完 PUT 回来。
 * `entries` 是从原文解析出来的结构化视图，只用于展示与注入（**不再写回去**：
 * 解析是有损的，把解析结果反写会把用户手写的格式吃成我们的格式）。
 */
export const AgentMemory = z.object({
  agentId: z.string(),
  /** 文件路径（给用户看"记忆存在哪儿"） */
  path: z.string(),
  markdown: z.string(),
  entries: z.array(MemoryEntry),
  /** 保留了多少份历史快照 */
  historyCount: z.number().int(),
});
export type AgentMemory = z.infer<typeof AgentMemory>;

/** 直接保存整个文件（用户在编辑器里改完点保存）。上限 200KB：够写几千条，也挡得住粘贴一整个仓库。 */
export const SaveMemoryInput = z.object({
  markdown: z.string().max(200_000),
});
export type SaveMemoryInput = z.infer<typeof SaveMemoryInput>;

/** 一份历史快照。stamp 是写快照那一刻的标识（文件名主干，时间序可排）。 */
export const MemoryVersion = z.object({
  stamp: z.string(),
  createdAt: z.number().int(),
  bytes: z.number().int(),
});
export type MemoryVersion = z.infer<typeof MemoryVersion>;

export const MemoryVersions = z.object({
  versions: z.array(MemoryVersion),
});
export type MemoryVersions = z.infer<typeof MemoryVersions>;

/** 回滚到某一版：回滚本身也留一份快照（否则回滚不可再撤）。 */
export const RestoreMemoryInput = z.object({
  stamp: z.string().min(1),
});
export type RestoreMemoryInput = z.infer<typeof RestoreMemoryInput>;

/** 一次最多保留多少份快照。超过就删最旧的。 */
export const MAX_MEMORY_VERSIONS = 30;

/** 注入系统提示时最多带多少字符：记忆再多也不该把上下文吃掉 */
export const MEMORY_PROMPT_BUDGET = 2000;
