import { z } from "zod";
import { ToolError, type MemoryCategoryName, type ToolDefinition, type ToolResult } from "./types.js";

/**
 * 长期记忆工具（《10-架构/03》§5）。
 *
 * 只有两个：记一条、查一遍。
 *
 * **没有 `update_memory`**：改一条记忆等于"忘掉旧的、记住新的"，
 * 而"忘掉"本身是个有后果的动作（用户可能正要它记住那件事）。
 * 让模型先 `forget` 再 `remember`，两步都出现在对话记录里，用户看得见。
 *
 * **写记忆不需要审批**：它的副作用只落在 Bot 自己的记忆文件里，不碰用户的任何东西。
 * 拿它去弹审批，等于把"审批"变成一种日常噪音——真正的危险操作（删文件、点按钮）
 * 就更难被认真对待了。
 */

const CATEGORY_NAMES = ["fact", "preference", "project", "lesson", "other"] as const;

const RememberInput = z.object({
  content: z
    .string()
    .min(1)
    .max(500)
    .describe("要记住的一件事，一句话。用户说的原话、他的偏好、项目的约定、踩过的坑都算"),
  category: z
    .enum(CATEGORY_NAMES)
    .optional()
    .describe("分类：fact 事实 / preference 偏好 / project 项目 / lesson 教训 / other。不确定就不填"),
  pinned: z
    .boolean()
    .optional()
    .describe("重要到每次都要带上的（比如「不要用 emoji」），才填 true。默认不加"),
});

function requireMemory(ctx: { memory?: { append: unknown } }): NonNullable<{ append: unknown }> {
  if (ctx.memory === undefined) {
    throw new ToolError("BAD_ARGS", "宿主没有提供记忆服务，这次记不下来。");
  }
  return ctx.memory as NonNullable<{ append: unknown }>;
}

export const rememberTool: ToolDefinition<z.infer<typeof RememberInput>> = {
  name: "remember",
  description:
    "把一件事记进长期记忆，以后每次对话都会带上。用户说「记住…」「以后都…」、或者你发现了一件长期有用的事实（他的习惯、项目的约定、上次踩的坑）时用它。一条只记一件事，别把三件事塞一行。",
  inputSchema: RememberInput,
  capabilities: ["mem.write"],
  groups: ["memory"],
  minTier: "workspace",
  timeoutMs: 5_000,
  outputBudgetChars: 1_000,
  async execute(input, ctx): Promise<ToolResult> {
    const memory = requireMemory(ctx);
    const handle = memory as unknown as {
      append(input: { content: string; category?: MemoryCategoryName; pinned?: boolean }): {
        deduped: boolean;
        total: number;
        conflictsWith?: readonly string[];
      };
    };
    const result = handle.append({
      content: input.content,
      ...(input.category === undefined ? {} : { category: input.category }),
      ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
    });
    /**
     * 冲突要说出来，但**不要替用户做决定**：两条都留着（用户会在界面上看到冲突标记），
     * 模型能做的是"知道有这么回事"。它自己删旧的那条是危险的——"情况变了"和
     * "之前记错了"在文本上长得一模一样。
     */
    const conflicts = result.conflictsWith ?? [];
    const conflictNote =
      conflicts.length === 0
        ? ""
        : `\n注意：这条和你之前记的「${conflicts[0]}」${conflicts.length > 1 ? `等 ${conflicts.length} 条` : ""}有点像。两条都留着（用户在界面上能看到冲突标记）；如果旧的确实过时了，先用 recall 确认原文再 forget。`;
    // 说"已经有这条"而不是"已记住"：后者会让模型以为它刚覆盖了什么
    const content = result.deduped
      ? `这条记忆已经有了，没有重复写。现在一共 ${result.total} 条。`
      : `记住了。现在一共 ${result.total} 条。${input.pinned === true ? "（已标为重要，每次对话都会带上）" : ""}${conflictNote}`;
    return { content, meta: { totalChars: content.length } };
  },
};

const RecallInput = z.object({
  query: z
    .string()
    .min(1)
    .optional()
    .describe("只找包含这几个字的记忆。不填就列出全部（按重要与时间排序）"),
});

export const recallMemoryTool: ToolDefinition<z.infer<typeof RecallInput>> = {
  name: "recall",
  description:
    "查一遍自己记得的事。系统提示里已经带了最要紧的那些；当它写着「还有 N 条没显示」、或者用户问「你还记得我之前说过什么吗」的时候用。",
  inputSchema: RecallInput,
  capabilities: ["mem.write"],
  groups: ["memory"],
  minTier: "workspace",
  timeoutMs: 5_000,
  outputBudgetChars: 12_000,
  async execute(input, ctx): Promise<ToolResult> {
    const memory = requireMemory(ctx) as unknown as {
      list(): Array<{ content: string; category: MemoryCategoryName; pinned: boolean; updatedAt: number }>;
    };
    const all = memory.list();
    const needle = input.query?.trim().toLowerCase() ?? "";
    const hits =
      needle === ""
        ? all
        : all.filter(
            (entry) => entry.content.toLowerCase().includes(needle) || entry.category.toLowerCase().includes(needle),
          );
    if (hits.length === 0) {
      const content =
        needle === ""
          ? "现在还什么都没记住。"
          : `没有哪条记忆提到「${input.query}」。现在一共记得 ${all.length} 条，用 recall（不填 query）可以都看一遍。`;
      return { content, meta: { totalChars: content.length } };
    }
    // 重要的先上，其余按新到旧——与注入顺序同一套规则，模型看到的次序才是稳定的
    const ordered = hits.toSorted(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
    );
    const lines = ordered.map(
      (entry) => `- [${entry.category}]${entry.pinned ? "（重要）" : ""} ${entry.content}`,
    );
    const head = needle === "" ? `记得 ${hits.length} 条：` : `有 ${hits.length} 条提到「${input.query}」：`;
    const content = `${head}\n${lines.join("\n")}`;
    return { content, meta: { totalChars: content.length } };
  },
};

const ForgetInput = z.object({
  content: z.string().min(1).max(500).describe("要删掉的那条记忆的原文，必须与 recall 里显示的完全一致"),
});

export const forgetTool: ToolDefinition<z.infer<typeof ForgetInput>> = {
  name: "forget",
  description:
    "删掉一条记忆（按内容精确匹配，先从 recall 拿到原文）。只在你确定这条已经过时或写错时用——删掉就没了，用户可能会觉得你忘了他交代过的事。",
  inputSchema: ForgetInput,
  capabilities: ["mem.write"],
  groups: ["memory"],
  minTier: "workspace",
  timeoutMs: 5_000,
  outputBudgetChars: 1_000,
  async execute(input, ctx): Promise<ToolResult> {
    const memory = requireMemory(ctx) as unknown as {
      remove(content: string): { removed: boolean; total: number };
    };
    const result = memory.remove(input.content);
    const content = result.removed
      ? `那条记忆删掉了。现在还剩 ${result.total} 条。`
      : `没找到完全一致的那条记忆。先用 recall 看看原文是怎么写的——差一个字都匹配不上。`;
    return { content, meta: { totalChars: content.length } };
  },
};

export const MEMORY_TOOLS: readonly ToolDefinition[] = [rememberTool, recallMemoryTool, forgetTool];
