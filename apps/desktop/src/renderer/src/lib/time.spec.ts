import { describe, expect, it } from "vitest";
import { formatLastActive } from "./time.js";

// 本地时间构造：比对的是本地日历日，用 Date.UTC 会在东八区把日期挤到前一天
const now = new Date(2026, 0, 15, 10, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("最后活跃文案", () => {
  it("没有会话时直说还没聊过", () => {
    expect(formatLastActive(null, now)).toBe("还没聊过");
  });

  it("一分钟以内是刚刚", () => {
    expect(formatLastActive(now - 30_000, now)).toBe("刚刚");
  });

  it("分钟级给分钟", () => {
    expect(formatLastActive(now - 3 * MINUTE, now)).toBe("3 分钟前");
    expect(formatLastActive(now - 59 * MINUTE, now)).toBe("59 分钟前");
    expect(formatLastActive(now - 60 * MINUTE, now)).toBe("1 小时前");
  });

  it("小时级给小时", () => {
    expect(formatLastActive(now - 3 * HOUR, now)).toBe("3 小时前");
  });

  it("跨过一天显示昨天", () => {
    // 昨天 09:00，距今 25 小时
    expect(formatLastActive(new Date(2026, 0, 14, 9, 0, 0).getTime(), now)).toBe("昨天");
  });

  it("一周内给天数", () => {
    expect(formatLastActive(new Date(2026, 0, 12, 10, 0, 0).getTime(), now)).toBe("3 天前");
    expect(formatLastActive(new Date(2026, 0, 8, 10, 0, 0).getTime(), now)).toBe("7 天前");
  });

  it("超过一周显示日期，同年不写年份", () => {
    expect(formatLastActive(new Date(2026, 0, 7, 10, 0, 0).getTime(), now)).toBe("1月7日");
  });

  it("跨年的日期带上年份", () => {
    const early = new Date(2026, 0, 5, 10, 0, 0).getTime();
    expect(formatLastActive(new Date(2025, 11, 20, 10, 0, 0).getTime(), early)).toBe("2025年12月20日");
  });

  it("时钟漂移（时间在未来）时不说负数", () => {
    expect(formatLastActive(now + 5_000, now)).toBe("刚刚");
  });
});
