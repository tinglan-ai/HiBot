import { z } from "zod";
import { ALL_TOOLS } from "./all-tools.js";
import { selectTools, type SelectInput } from "./select.js";
import type { ToolDefinition } from "./types.js";

/** 工具注册表。新增工具必须写进 all-tools.ts，否则模型看不到、权限也判不到。 */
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
 * 按需投喂入口：绑定全量工具表，调用方（host/turn.ts）只关心"这一轮给哪些"。
 *
 * 绑定放在这里而不是 select.ts，是因为 select.ts 不能反向 import registry——
 * registry 已经依赖 select，再反向 import 就成环，ESM 下会拿到半初始化的绑定。
 */
export function selectToolsFor(input: SelectInput): readonly ToolDefinition[] {
  return selectTools(input, ALL_TOOLS);
}

/**
 * 生成发给模型的工具描述（OpenAI function calling 格式）。
 *
 * 用 zod 4 内置的 toJSONSchema，不引第三方转换库：同一份 Zod schema 同时是
 * 模型侧 JSON Schema、执行前校验、审批指纹的输入（《10-架构/04》§1.2）。
 *
 * 不传 tools 时给全量，老的调用点不受影响；按需投喂传 selectToolsFor 的结果。
 */
export function toOpenAiTools(tools: readonly ToolDefinition[] = ALL_TOOLS): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: z.toJSONSchema(t.inputSchema, { io: "input" }) as Record<string, unknown>,
    },
  }));
}
