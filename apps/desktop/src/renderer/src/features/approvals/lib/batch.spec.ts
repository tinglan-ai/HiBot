import { describe, expect, it } from "vitest";
import type { ApprovalSummary } from "@hibot/protocol";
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
