import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ALL_TOOLS } from "../src/all-tools.js";
import { requestToolsTool, REQUEST_TOOLS_NAME } from "../src/builtin-request.js";
import { selectToolsFor, toOpenAiTools } from "../src/registry.js";
import { parseToolRequest, selectTools, type SelectInput } from "../src/select.js";
import type { PermissionTier, ToolDefinition, ToolGroup } from "../src/types.js";

/** 默认输入：闲聊、工作区档、没有后台任务、没用过工具。各用例只改自己关心的字段。 */
function input(over: Partial<SelectInput> = {}): SelectInput {
  // 默认文本必须真的"什么意图都没有"：早先写的是"今天天气怎么样"，
  // 联网意图上线后它命中了「今天」，于是"闲聊"这条用例其实在测另一件事。
  return { text: "你好呀", tier: "workspace", hasLiveJobs: false, recentTools: [], ...over };
}

function names(tools: readonly ToolDefinition[]): string[] {
  return tools.map((tool) => tool.name);
}

/** 只用来测选子集的替身：selectTools 不看 execute，但类型要求它存在。 */
function fake(
  name: string,
  groups: readonly ToolGroup[],
  minTier: PermissionTier = "readonly",
): ToolDefinition {
  return {
    name,
    description: `${name} 的替身`,
    inputSchema: z.unknown(),
    capabilities: [],
    groups,
    minTier,
    timeoutMs: 1_000,
    outputBudgetChars: 100,
    execute: async () => ({ content: "" }),
  };
}

describe("selectTools：恒定投喂", () => {
  it("闲聊只给只读入口和 request_tools", () => {
    const got = names(selectTools(input(), ALL_TOOLS));
    expect(got).toEqual(["read_file", "list_dir", "search_files", "read_skill", REQUEST_TOOLS_NAME]);
  });

  it("request_tools 永远在，空消息也不例外", () => {
    for (const text of ["", "嗯", "???"]) {
      expect(names(selectTools(input({ text }), ALL_TOOLS)), text).toContain(REQUEST_TOOLS_NAME);
    }
  });
});

describe("selectTools：意图关键词", () => {
  it("闲聊不投 run_command", () => {
    const got = names(selectTools(input({ text: "你好呀，介绍一下你自己" }), ALL_TOOLS));
    expect(got).not.toContain("run_command");
  });

  it("写意图投写类工具，不投执行类", () => {
    for (const text of ["帮我把这个文件改一下", "新建一个 README", "delete the temp folder", "重命名这个目录"]) {
      const got = names(selectTools(input({ text }), ALL_TOOLS));
      expect(got, text).toEqual(expect.arrayContaining(["write_file", "edit_file", "delete_path"]));
      expect(got, text).not.toContain("run_command");
    }
  });

  it("执行意图投 run_command，不投写类", () => {
    for (const text of ["跑一下测试", "npm install", "看看 git 状态", "build 一下"]) {
      const got = names(selectTools(input({ text }), ALL_TOOLS));
      expect(got, text).toContain("run_command");
      expect(got, text).not.toContain("write_file");
    }
  });

  it("写和执行同时命中就两边都给", () => {
    const got = names(selectTools(input({ text: "改完这些代码再跑一遍测试" }), ALL_TOOLS));
    expect(got).toEqual(expect.arrayContaining(["write_file", "run_command"]));
  });
});

describe("selectTools：生图意图", () => {
  it("说了'画一张'就投 generate_image（中英文都认）", () => {
    for (const text of [
      "帮我画一只猫",
      "画一张海报",
      "给这篇文章配个图",
      "生图：赛博朋克城市夜景",
      "给我做个 logo",
      "generate an image of a red fox",
      "draw a cat sitting on a keyboard",
      "make a poster for the launch",
    ]) {
      expect(names(selectTools(input({ text }), ALL_TOOLS)), text).toContain("generate_image");
    }
  });

  it("没提生图就不投——它每次调用都花钱，不能常驻", () => {
    for (const text of [
      "看看工作区里有什么文件",
      "跑一下测试",
      "帮我把这个文件改一下",
      "今天天气怎么样",
      "记住我喜欢用 pnpm",
    ]) {
      expect(names(selectTools(input({ text }), ALL_TOOLS)), text).not.toContain("generate_image");
    }
  });

  it("生图意图不会把常规只读工具挤掉", () => {
    const got = names(selectTools(input({ text: "帮我画一只猫" }), ALL_TOOLS));
    expect(got).toEqual(expect.arrayContaining(["read_file", "list_dir", "search_files", REQUEST_TOOLS_NAME]));
  });
});

describe("selectTools：后台任务", () => {
  it("有活在跑就投 jobs 类和执行类", () => {
    const got = names(selectTools(input({ text: "在吗", hasLiveJobs: true }), ALL_TOOLS));
    expect(got).toEqual(expect.arrayContaining(["run_command", "read_process_output", "kill_process"]));
  });

  it("近期用过 jobs 工具也当成有活在跑", () => {
    const got = names(selectTools(input({ text: "继续", recentTools: ["read_process_output"] }), ALL_TOOLS));
    expect(got).toEqual(expect.arrayContaining(["run_command", "read_process_output", "kill_process"]));
  });

  it("只读档下 jobs 只剩读输出（停止要工作区档）", () => {
    const got = names(selectTools(input({ tier: "readonly", hasLiveJobs: true }), ALL_TOOLS));
    expect(got).toContain("read_process_output");
    expect(got).not.toContain("kill_process");
  });
});

describe("selectTools：近期工具与申请", () => {
  it("近期用过的工具所属组整组保留", () => {
    const got = names(selectTools(input({ text: "继续", recentTools: ["edit_file"] }), ALL_TOOLS));
    expect(got).toEqual(expect.arrayContaining(["write_file", "edit_file", "delete_path"]));
  });

  it("requested 里的工具注入", () => {
    const got = names(selectTools(input({ requested: ["delete_path"] }), ALL_TOOLS));
    expect(got).toContain("delete_path");
  });

  it("requested 里不存在的工具名不影响结果", () => {
    expect(names(selectTools(input({ requested: ["no_such_tool"] }), ALL_TOOLS))).toEqual([
      "read_file",
      "list_dir",
      "search_files",
      "read_skill",
      REQUEST_TOOLS_NAME,
    ]);
  });
});

describe("selectTools：档位过滤", () => {
  it("只读档下写意图也投不了写类工具", () => {
    expect(names(selectTools(input({ text: "帮我改一下代码", tier: "readonly" }), ALL_TOOLS))).toEqual([
      "read_file",
      "list_dir",
      "search_files",
      "read_skill",
      REQUEST_TOOLS_NAME,
    ]);
  });

  it("requested 也过滤：申请一个需要更高档位的工具不给", () => {
    const got = names(selectTools(input({ tier: "readonly", requested: ["run_command"] }), ALL_TOOLS));
    expect(got).not.toContain("run_command");
  });

  it("替身工具的 minTier 同样生效", () => {
    const all = [fake("needs_full", ["write"], "full"), fake("needs_ws", ["write"], "workspace")];
    const writeText = input({ text: "改一下这个文件" });
    expect(names(selectTools({ ...writeText, tier: "readonly" }, all))).toEqual([]);
    expect(names(selectTools({ ...writeText, tier: "workspace" }, all))).toEqual(["needs_ws"]);
  });

  it("完全档 + 全类意图时给全量", () => {
    // 文本要覆盖**每一类**意图：写、执行、屏幕、记忆、生图、联网。少一类，那个组就不会出现——
    // 这条用例的价值正是"所有意图都在时一个工具都不漏"，不是"随便一句话给全量"。
    const got = names(
      selectTools(
        input({
          text: "改代码并跑测试，点一下那个按钮，画一张海报，顺便记住这件事，再去网上搜一下最新价格",
          tier: "full",
          hasLiveJobs: true,
        }),
        ALL_TOOLS,
      ),
    );
    expect(got).toEqual(names(ALL_TOOLS));
  });
});

describe("selectTools：顺序稳定", () => {
  it("输出顺序跟 all 一致，不受申请顺序影响", () => {
    const got = names(selectTools(input({ requested: ["write_file", "read_file"] }), ALL_TOOLS));
    expect(got).toEqual(["read_file", "list_dir", "write_file", "search_files", "read_skill", REQUEST_TOOLS_NAME]);
  });

  it("同一输入调两次结果完全一致（prompt 缓存靠它）", () => {
    const i = input({ text: "改一下这个文件", recentTools: ["run_command"], requested: ["kill_process"] });
    expect(names(selectTools(i, ALL_TOOLS))).toEqual(names(selectTools(i, ALL_TOOLS)));
  });

  it("自定义 all 的顺序说了算", () => {
    const all = [fake("c", ["write"]), fake("a", ["read"]), fake("b", ["write"])];
    expect(names(selectTools(input({ text: "改一下" }), all))).toEqual(["c", "b"]);
  });
});

describe("selectToolsFor 与 toOpenAiTools", () => {
  it("selectToolsFor 就是绑定了全量工具表的 selectTools", () => {
    const i = input({ text: "跑测试", hasLiveJobs: true });
    expect(names(selectToolsFor(i))).toEqual(names(selectTools(i, ALL_TOOLS)));
  });

  it("toOpenAiTools 默认全量，传子集时只出子集", () => {
    expect(toOpenAiTools()).toHaveLength(ALL_TOOLS.length);
    const subset = toOpenAiTools(selectToolsFor(input()));
    expect(subset.map((t) => t.function.name)).toEqual([
      "read_file",
      "list_dir",
      "search_files",
      "read_skill",
      REQUEST_TOOLS_NAME,
    ]);
    expect(subset[0]?.function.parameters["type"]).toBe("object");
  });
});

describe("parseToolRequest", () => {
  it("合法参数解析出名字", () => {
    const r = parseToolRequest('{"tools": ["edit_file", "run_command"], "reason": "要改代码再跑测试"}');
    expect(r).toEqual({ names: ["edit_file", "run_command"], unknown: [] });
  });

  it("不存在的工具名进 unknown，但仍然算申请过", () => {
    const r = parseToolRequest('{"tools": ["no_such_tool", "read_file"], "reason": "试试"}');
    expect(r.names).toEqual(["no_such_tool", "read_file"]);
    expect(r.unknown).toEqual(["no_such_tool"]);
  });

  it("坏 JSON / 形状不对都不抛，当成没申请", () => {
    for (const raw of ["", "  ", "{not json", "[]", '{"tools": "edit_file"}', "null"]) {
      expect(parseToolRequest(raw), raw).toEqual({ names: [], unknown: [] });
    }
  });

  it("非字符串、空串、重名都被丢掉", () => {
    const r = parseToolRequest('{"tools": ["read_file", "", 42, "read_file", " edit_file "]}');
    expect(r.names).toEqual(["read_file", "edit_file"]);
  });

  it("最多认 20 个（和工具参数上限一致）", () => {
    const many = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const r = parseToolRequest(JSON.stringify({ tools: many, reason: "太多了" }));
    expect(r.names).toHaveLength(20);
    expect(r.unknown).toHaveLength(20);
  });
});

describe("request_tools 工具本身", () => {
  it("只读档、meta 组、带 ui.notify，且不在工具内判权限", async () => {
    expect(requestToolsTool.name).toBe(REQUEST_TOOLS_NAME);
    expect(requestToolsTool.minTier).toBe("readonly");
    expect(requestToolsTool.groups).toEqual(["meta"]);
    expect(requestToolsTool.capabilities).toEqual(["ui.notify"]);

    const r = await requestToolsTool.execute(
      { tools: ["edit_file"], reason: "要改文件" },
      { workspaceRoot: ".", tier: "readonly", signal: new AbortController().signal },
    );
    expect(r.content).toContain("已提交申请");
    expect(r.isError).toBeUndefined();
  });

  it("每个内置工具都声明了分组（漏填会让它在某些 turn 里消失）", () => {
    for (const tool of ALL_TOOLS) {
      expect(tool.groups.length, tool.name).toBeGreaterThan(0);
    }
  });
});
