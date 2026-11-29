import { z } from "zod";
import { truncateOutput } from "./truncate.js";
import { ToolError, type ToolContext, type ToolDefinition, type ToolResult } from "./types.js";

const ReadSkillInput = z.object({
  name: z.string().min(1).max(64).describe("已启用技能的 id"),
  path: z.string().optional().describe("references/ 下的相对文件路径；省略时读取 SKILL.md 正文"),
});

export const readSkillTool: ToolDefinition<z.infer<typeof ReadSkillInput>> = {
  name: "read_skill",
  description: "读取当前 Bot 已启用技能的正文或 references/ 中的文档。只读，不会执行技能脚本。",
  inputSchema: ReadSkillInput,
  capabilities: ["fs.read"],
  groups: ["meta"],
  minTier: "readonly",
  timeoutMs: 5_000,
  outputBudgetChars: 24_000,
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.skills === undefined) throw new ToolError("NOT_FOUND", "当前 Bot 没有可读取的已启用技能。");
    let body: string;
    try {
      body = ctx.skills.read(input.name, input.path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.startsWith("NOT_FOUND:") ? "NOT_FOUND" : "BAD_ARGS";
      throw new ToolError(code, message.replace(/^(?:NOT_FOUND|BAD_ARGS):\s*/u, ""));
    }
    const result = truncateOutput(body, this.outputBudgetChars);
    return { content: result.content, truncated: result.truncated, meta: { totalChars: result.totalChars } };
  },
};
