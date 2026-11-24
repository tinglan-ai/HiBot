import { describe, expect, it } from "vitest";
import { TOOL_ACTION_LABELS, UNKNOWN_TOOL_NOUN, toolNoun, type ApprovalSummary } from "@hibot/protocol";
import { MIN_BATCH_SIZE, batchLabel, groupApprovals } from "./batch.js";

/** 只写测试关心到的字段，其余给一组合理默认值：审批的其他字段和合并规则无关。 */
function approval(over: Partial<ApprovalSummary> & { id: string }): ApprovalSummary {
  return {
    sessionId: "s-1",
    agentId: "a-1",
    toolName: "delete_path",
    description: "delete_path：build",
    reason: "delete_path 会删掉东西，需要你确认",
    argsPreview: '{"path":"build"}',
    targetPath: "C:\\work\\build",
    impact: "将删除该路径及其全部内容，无法撤销",
    highRisk: true,
    grantScope: null,
    status: "pending",
    createdAt: 1,
    expiresAt: 2,
    decidedAt: null,
    ...over,
  };
}

const kinds = (groups: ReturnType<typeof groupApprovals>): string[] =>
  groups.map((group) => (group.kind === "batch" ? `batch:${group.approvals.length}` : `single:${group.approval.id}`));

describe("groupApprovals", () => {
  it("同会话同工具同风险的连续 3 条合成一组", () => {
    const groups = groupApprovals([approval({ id: "1" }), approval({ id: "2" }), approval({ id: "3" })]);
    expect(groups).toHaveLength(1);
    expect(kinds(groups)).toEqual(["batch:3"]);
    const first = groups[0];
    expect(first?.kind === "batch" ? first.approvals.map((a) => a.id) : []).toEqual(["1", "2", "3"]);
  });

  it("少于 3 条不合并：两张卡比一张卡加一次展开更好读", () => {
    const groups = groupApprovals([approval({ id: "1" }), approval({ id: "2" })]);
    expect(kinds(groups)).toEqual(["single:1", "single:2"]);
    expect(MIN_BATCH_SIZE).toBe(3);
  });

  it("中间夹一条别的就断开：列表顺序是用户核对这张卡的唯一线索", () => {
    const groups = groupApprovals([
      approval({ id: "1" }),
      approval({ id: "2" }),
      approval({ id: "3", toolName: "run_command", description: "运行命令：echo hi" }),
      approval({ id: "4" }),
    ]);
    expect(kinds(groups)).toEqual(["single:1", "single:2", "single:3", "single:4"]);
  });

  it("换会话不合并：不同会话的审批不属于同一件事", () => {
    const groups = groupApprovals([
      approval({ id: "1" }),
      approval({ id: "2" }),
      approval({ id: "3", sessionId: "s-2" }),
    ]);
    expect(kinds(groups)).toEqual(["single:1", "single:2", "single:3"]);
  });

  it("风险等级不同不合并：合并卡的红条只能有一个含义", () => {
    const groups = groupApprovals([
      approval({ id: "1" }),
      approval({ id: "2" }),
      approval({ id: "3", highRisk: false, grantScope: "path" }),
    ]);
    expect(kinds(groups)).toEqual(["single:1", "single:2", "single:3"]);
  });

  it("连续 5 条仍然只合成一组，不会切成 3+2", () => {
    const groups = groupApprovals([
      approval({ id: "1" }),
      approval({ id: "2" }),
      approval({ id: "3" }),
      approval({ id: "4" }),
      approval({ id: "5" }),
    ]);
    expect(kinds(groups)).toEqual(["batch:5"]);
  });

  it("空列表给空结果", () => {
    expect(groupApprovals([])).toEqual([]);
  });
});

describe("batchLabel", () => {
  it("标题写数量 + 人认得的动词", () => {
    expect(batchLabel([approval({ id: "1" }), approval({ id: "2" }), approval({ id: "3" })])).toBe(
      "3 个同类操作 · 删除",
    );
    expect(batchLabel([approval({ id: "1", toolName: "run_command", description: "运行命令：echo hi" })])).toBe(
      "1 个同类操作 · 命令",
    );
  });

  it("认不出的工具退回描述前缀，认不出前缀就退回工具名——绝不编一个动词", () => {
    // MCP 工具名：描述是「mcp__fs__remove：build」
    expect(
      batchLabel([
        approval({ id: "1", toolName: "mcp__fs__remove", description: "mcp__fs__remove：build" }),
      ]),
    ).toBe("1 个同类操作 · mcp__fs__remove");
    // 描述里没有冒号：前缀等于整句，不能把它当成动词
    expect(batchLabel([approval({ id: "1", toolName: "custom_tool", description: "随便动一下" })])).toBe(
      "1 个同类操作 · custom_tool",
    );
    // 描述前缀确实是个人话：「运行命令：…」
    expect(
      batchLabel([approval({ id: "1", toolName: "custom_tool", description: "批量上传：build" })]),
    ).toBe("1 个同类操作 · 批量上传");
  });

  it("空数组不崩：数量照写，动词退回「操作」", () => {
    expect(batchLabel([])).toBe("0 个同类操作 · 操作");
  });
});

/**
 * 类别词是这一轮从 batch.ts 搬去 protocol 的（同一批工具只留一本词账）。
 * 下面这组用例就是那次搬家的回归网：标题逐字不变，且每个工具的名词都被点名过一次。
 */
const EXPECTED_NOUNS: ReadonlyArray<readonly [string, string]> = [
  ["delete_path", "删除"],
  ["run_command", "命令"],
  ["write_file", "写文件"],
  ["edit_file", "改文件"],
  ["read_file", "读文件"],
  ["list_dir", "看目录"],
  ["search_files", "找文件"],
  // 这三个没有类别词：合并卡对它们退回描述前缀（「结束进程：…」→「结束进程」），
  // 和搬表之前一模一样，不是漏了
  ["kill_process", UNKNOWN_TOOL_NOUN],
  ["read_process_output", UNKNOWN_TOOL_NOUN],
  ["request_tools", UNKNOWN_TOOL_NOUN],
  // 看屏幕的两个（CU-1）也是只读：只出现在聊天流的工具卡上，不进审批合并卡。
  // 它们有动作词（「读界面 · 记事本」）但不需要类别词——真进了合并卡也是退回描述前缀。
  ["list_windows", UNKNOWN_TOOL_NOUN],
  ["read_ui_tree", UNKNOWN_TOOL_NOUN],
  // 这两个真的会进合并卡（每一条都要批准），所以有真实类别词
  ["invoke_ui_element", "点控件"],
  ["set_ui_value", "填输入框"],
  ["send_hotkey", "发快捷键"],
  ["window_control", "管窗口"],
  // 生图：每一条都要批准（花钱），所以必须有类别词——合并卡上是「3 个同类操作 · 画图」，
  // 比「· 操作」有用得多
  ["generate_image", "画图"],
  // 插件 / MCP 工具永远查不到，只能走兜底
  ["mcp__fs__remove", UNKNOWN_TOOL_NOUN],
];

describe("toolNoun（词表搬去 protocol 之后）", () => {
  it("已知工具的名词逐字不变：合并卡的标题老用户是认得的", () => {
    for (const [toolName, noun] of EXPECTED_NOUNS) {
      // 「工具名=名词」的写法让失败信息直接指出是哪一个工具漂了
      expect(`${toolName}=${toolNoun(toolName)}`).toBe(`${toolName}=${noun}`);
    }
  });

  it("动作词表里的每个工具都在上面被点名过：新增工具必须当场定类别词", () => {
    // 没有这道闸，新增的工具会悄悄落进兜底，合并卡上出现「3 个同类操作 · 操作」
    const named = new Set(EXPECTED_NOUNS.map(([toolName]) => toolName));
    expect(Object.keys(TOOL_ACTION_LABELS).filter((toolName) => !named.has(toolName))).toEqual([]);
  });

  it("未知名回退「操作」，不编一个可能说错的词", () => {
    expect(UNKNOWN_TOOL_NOUN).toBe("操作");
    expect(toolNoun("mystery_tool")).toBe(UNKNOWN_TOOL_NOUN);
    expect(toolNoun("")).toBe(UNKNOWN_TOOL_NOUN);
  });

  it("合并卡标题逐字仍与改动前一致（含没有类别词的老路）", () => {
    expect(batchLabel([approval({ id: "1", toolName: "delete_path", description: "删除 · build" })])).toBe(
      "1 个同类操作 · 删除",
    );
    expect(batchLabel([approval({ id: "1", toolName: "search_files", description: "找文件 · a.txt" })])).toBe(
      "1 个同类操作 · 找文件",
    );
    // 没有类别词的工具一直走描述前缀，搬家不该顺手把它改掉
    expect(batchLabel([approval({ id: "1", toolName: "kill_process", description: "结束进程：1234" })])).toBe(
      "1 个同类操作 · 结束进程",
    );
  });
});
