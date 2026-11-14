import { z } from "zod";
import type { ToolDefinition, ToolResult } from "./types.js";

/**
 * request_tools：按需投喂漏了工具时的补要通道（《10-架构/04》§2.15）。
 *
 * 为什么不在工具内做权限判定：它只负责让模型把"这轮还需要什么"说出来，
 * 给不给由宿主在下一轮按档位和工具表决定。工具自己再判一遍，就多一套必然和宿主不同步的规则。
 */

export const REQUEST_TOOLS_NAME = "request_tools";

/** 一次最多申请 20 个。要半张表说明投喂规则漏得离谱，该去修规则而不是照单全给。 */
const MAX_REQUESTED_TOOLS = 20;

const RequestToolsInput = z.object({
  tools: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(MAX_REQUESTED_TOOLS)
    .describe("要申请的工具名，最多 20 个"),
  reason: z.string().min(1).max(500).describe("为什么这一轮需要这些工具，一句话说明"),
});

export const requestToolsTool: ToolDefinition<z.infer<typeof RequestToolsInput>> = {
  name: REQUEST_TOOLS_NAME,
  description:
    "申请这一轮没给到的工具，下一轮就能用。发现需要某个操作却没有对应工具时用它；只申请真正要用的几个，多了反而拖慢。",
  inputSchema: RequestToolsInput,
  capabilities: ["ui.notify"],
  groups: ["meta"],
  minTier: "readonly",
  timeoutMs: 5_000,
  outputBudgetChars: 500,
  async execute(): Promise<ToolResult> {
    // 真正的登记在宿主那一侧（解析参数 → 下一轮并进 requested），这里只负责给模型一个明确回执
    return { content: "已提交申请，下一轮会看到这些工具。" };
  },
};
