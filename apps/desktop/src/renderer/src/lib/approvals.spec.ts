import { describe, expect, it } from "vitest";
import { approvalStatusLabel, approvalStatusTone, formatDecidedAt, isDecided } from "./approvals.js";

// 本地时间构造：断言的是本地时钟上的时分，用 Date.UTC 在东八区会差 8 小时
const now = new Date(2026, 0, 15, 10, 0, 0).getTime();

describe("已处理审批的状态文案", () => {
  it("六种终态各说人话，且和用户点过的按钮对得上", () => {
    expect(approvalStatusLabel("approved_once")).toBe("已允许一次");
    expect(approvalStatusLabel("approved_task")).toBe("本任务内已允许");
    expect(approvalStatusLabel("approved_always")).toBe("已允许并记住");
    expect(approvalStatusLabel("denied")).toBe("已拒绝");
    // 超时不能写成"已拒绝"：用户没动手，说他拒过是冤枉
    expect(approvalStatusLabel("expired")).toBe("已超时");
    // 批准过但执行前复核没过：两件事都得写，只写「已批准」就是撒谎（批次 A2）
    expect(approvalStatusLabel("revoked")).toBe("已批准 · 复核未通过");
  });

  it("允许是绿、拒绝是红、超时与复核未通过是警示黄", () => {
    expect(approvalStatusTone("approved_once")).toBe("ok");
    expect(approvalStatusTone("approved_task")).toBe("ok");
    expect(approvalStatusTone("approved_always")).toBe("ok");
    expect(approvalStatusTone("denied")).toBe("bad");
    expect(approvalStatusTone("expired")).toBe("warn");
    // 不能是绿：绿色的「已批准」正是要修的那个谎；也不是红——用户批了，是环境变了
    expect(approvalStatusTone("revoked")).toBe("warn");
  });

  it("待处理不算已处理", () => {
    expect(isDecided("pending")).toBe(false);
    expect(isDecided("denied")).toBe(true);
  });
});

describe("已处理时间", () => {
  it("同年只写月日与时分，分钟补零", () => {
    expect(formatDecidedAt(new Date(2026, 10, 13, 9, 5, 0).getTime(), now)).toBe("11月13日 09:05");
  });

  it("跨年带上年份，否则去年的记录会看成今年", () => {
    expect(formatDecidedAt(new Date(2025, 11, 20, 18, 30, 0).getTime(), now)).toBe("2025年12月20日 18:30");
  });

  it("没有决定时间时直说未知，不显示 1970", () => {
    expect(formatDecidedAt(null, now)).toBe("时间未知");
  });
});
