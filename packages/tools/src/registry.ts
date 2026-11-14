import { z } from "zod";
import { BUILTIN_TOOLS } from "./builtin.js";
import { JOB_TOOLS } from "./builtin-jobs.js";
import { searchFilesTool } from "./builtin-search.js";
import { WRITE_TOOLS } from "./builtin-write.js";
import type { ToolDefinition } from "./types.js";

/**
 * 全部内置工具。
 *
 * 分文件装：读取类和写入类的风险等级差一个量级，混在一个文件里
 * 迟早会有人顺手把"写"的东西加到只读区旁边。
 */
const ALL_TOOLS: readonly ToolDefinition[] = [...BUILTIN_TOOLS, ...WRITE_TOOLS, ...JOB_TOOLS, searchFilesTool];

/** 工具注册表。新增工具必须在这里声明，否则模型看不到、权限也判不到。 */
const byName = new Map<string, ToolDefinition>();
for (const tool of ALL_TOOLS) {
  if (byName.has(tool.name)) throw new Error(`工具名重复：${tool.name}`);
  byName.set(tool.name, tool);
}

export function getTool(name: string): ToolDefinition | undefined {
  return byName.get(name);
}

export function listTools(): readonly ToolDefinition[] {
  return ALL_TOOLS;
}

/**
 * 生成发给模型的工具描述（OpenAI function calling 格式）。
 *
 * 用 zod 4 内置的 toJSONSchema，不引第三方转换库：同一份 Zod schema 同时是
 * 模型侧 JSON Schema、执行前校验、审批指纹的输入（《10-架构/04》§1.2）。
 */
export function toOpenAiTools(): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return ALL_TOOLS.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: z.toJSONSchema(t.inputSchema, { io: "input" }) as Record<string, unknown>,
    },
  }));
}
