import { describe, expect, it } from "vitest";
import { INTERRUPTED_SUMMARY, isStuckToolPart, planStuckToolRepairs } from "../src/crash-safety.js";

/**
 * 崩溃修补的判定。
 *
 * 这里的每一条都对应一次"真杀 Electron 才看得见"的现场，所以断言要钉在
 * "改不改、改成什么"上：错改一张还在等审批的卡，用户会以为操作失败了，
 * 而它其实只差一次点击。
 */

/** 与 turn.ts 写卡时一模一样的形状 */
const runningCard = (toolName = "run_command"): string =>
  JSON.stringify({ toolName, argsPreview: '{"command":"npm test"}', status: "running" });

const part = (id: string, messageId: string, content: string) => ({
  id,
  messageId,
  sessionId: "s1",
  content,
});

describe("isStuckToolPart", () => {
  it("运行中的卡才算残留", () => {
    expect(isStuckToolPart(runningCard())).toBe(true);
    expect(isStuckToolPart(JSON.stringify({ toolName: "read_file", status: "ok", summary: "完成" }))).toBe(false);
  });

  it("半截 JSON 不当残留：那张卡本来就渲染不出来，重写它等于替用户猜", () => {
    expect(isStuckToolPart('{"toolName":"run_command","status":"runn')).toBe(false);
    expect(isStuckToolPart("")).toBe(false);
    expect(isStuckToolPart("null")).toBe(false);
  });
});

describe("planStuckToolRepairs", () => {
  it("没有断点的残留卡改成失败，保留工具名与参数预览", () => {
    const repairs = planStuckToolRepairs([part("p1", "m1", runningCard())], []);
    expect(repairs).toHaveLength(1);
    expect(JSON.parse(repairs[0]?.content ?? "{}")).toEqual({
      toolName: "run_command",
      argsPreview: '{"command":"npm test"}',
      status: "error",
      summary: INTERRUPTED_SUMMARY,
    });
  });

  it("挂着断点的消息一张都不动：那条回合是真的停在等用户点审批", () => {
    const repairs = planStuckToolRepairs([part("p1", "m1", runningCard())], ["m1"]);
    expect(repairs).toEqual([]);
  });

  it("同一条消息里其余卡照修，只跳等待审批的那种现场", () => {
    // 一条消息可能连着调好几个工具：第一个卡在审批上，后面的调用根本没开始
    const repairs = planStuckToolRepairs(
      [part("p1", "m1", runningCard("write_file")), part("p2", "m2", runningCard())],
      ["m1"],
    );
    expect(repairs.map((r) => r.partId)).toEqual(["p2"]);
  });

  it("已经不是运行中的卡不重复修（修补是幂等的）", () => {
    const repaired = JSON.stringify({ toolName: "run_command", argsPreview: "", status: "error", summary: "x" });
    expect(planStuckToolRepairs([part("p1", "m1", repaired)], [])).toEqual([]);
  });

  it("工具名缺失时给空串，不把 undefined 写进卡片（界面会渲染成 undefined 三个字）", () => {
    const repairs = planStuckToolRepairs([part("p1", "m1", JSON.stringify({ status: "running" }))], []);
    expect(JSON.parse(repairs[0]?.content ?? "{}")).toMatchObject({ toolName: "", argsPreview: "" });
  });
});
