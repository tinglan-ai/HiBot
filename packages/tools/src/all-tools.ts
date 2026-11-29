import { BUILTIN_TOOLS } from "./builtin.js";
import { IMAGE_TOOLS } from "./builtin-image.js";
import { JOB_TOOLS } from "./builtin-jobs.js";
import { MEMORY_TOOLS } from "./builtin-memory.js";
import { CONTROL_TOOLS } from "./builtin-control.js";
import { HOTKEY_TOOLS } from "./builtin-hotkey.js";
import { SCREEN_TOOLS } from "./builtin-screen.js";
import { requestToolsTool } from "./builtin-request.js";
import { searchFilesTool } from "./builtin-search.js";
import { readSkillTool } from "./builtin-skill.js";
import { WRITE_TOOLS } from "./builtin-write.js";
import { WEB_TOOLS } from "./builtin-web.js";
import type { ToolDefinition } from "./types.js";

/**
 * 全部内置工具。数组顺序就是模型看到的工具表顺序，也是按需投喂的输出顺序。
 *
 * 为什么单独一个文件、而不是留在 registry.ts 里：select.ts 要判断"模型申请的工具名存不存在"，
 * 而 select 不能反过来 import registry（registry 依赖 select，ESM 成环会拿到半初始化的绑定）。
 * 这里是工具清单的唯一事实源：新增工具只改这一行数组。
 *
 * 工具实现仍然分文件装：读取类和写入类的风险等级差一个量级，混在一个文件里
 * 迟早会有人顺手把"写"的东西加到只读区旁边。
 */
export const ALL_TOOLS: readonly ToolDefinition[] = [
  ...BUILTIN_TOOLS,
  ...WRITE_TOOLS,
  ...JOB_TOOLS,
  ...SCREEN_TOOLS,
  ...CONTROL_TOOLS,
  ...HOTKEY_TOOLS,
  ...MEMORY_TOOLS,
  ...IMAGE_TOOLS,
  searchFilesTool,
  readSkillTool,
  ...WEB_TOOLS,
  requestToolsTool,
];
