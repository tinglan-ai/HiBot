import { describe, expect, it } from "vitest";
import { formatArchivedAt, formatGrantExpiry, formatLastActive } from "./time.js";

// 本地时间构造：比对的是本地日历日，用 Date.UTC 会在东八区把日期挤到前一天
const now = new Date(2026, 0, 15, 10, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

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

describe("归档时间文案", () => {
  it("沿用最后活跃的相对口径", () => {
    expect(formatArchivedAt(now - 3 * MINUTE, now)).toBe("3 分钟前归档");
    expect(formatArchivedAt(new Date(2026, 0, 12, 10, 0, 0).getTime(), now)).toBe("3 天前归档");
  });

  it("刚归档不说「刚刚归档」重复两遍「刚刚」", () => {
    expect(formatArchivedAt(now - 5_000, now)).toBe("刚刚归档");
  });

  it("旧宿主没给归档时间时直说不知道", () => {
    expect(formatArchivedAt(null, now)).toBe("归档时间未知");
  });
});

describe("授权剩余时间文案", () => {
  it("已经过期或时钟漂移时不显示负数", () => {
    expect(formatGrantExpiry(now - 1, now)).toBe("已过期");
    expect(formatGrantExpiry(now + 5_000, now + 6_000)).toBe("已过期");
  });

  it("不足一分钟单独说，别显示「还有 0 分钟」", () => {
    expect(formatGrantExpiry(now + 30_000, now)).toBe("还有不到 1 分钟");
  });

  it("分钟级向下取整", () => {
    expect(formatGrantExpiry(now + MINUTE, now)).toBe("还有 1 分钟");
    expect(formatGrantExpiry(now + 59 * MINUTE + 59_000, now)).toBe("还有 59 分钟");
  });

  it("小时级向下取整", () => {
    expect(formatGrantExpiry(now + HOUR, now)).toBe("还有 1 小时");
    expect(formatGrantExpiry(now + 23 * HOUR + 59 * MINUTE, now)).toBe("还有 23 小时");
  });

  it("天级向下取整：30 天授权过一会儿显示 29 天", () => {
    expect(formatGrantExpiry(now + 30 * DAY, now)).toBe("还有 30 天");
    expect(formatGrantExpiry(now + 30 * DAY - MINUTE, now)).toBe("还有 29 天");
  });

  it("命令授权是 7 天，刚批准时要说 7 天而不是 6 天", () => {
    expect(formatGrantExpiry(now + 7 * DAY, now)).toBe("还有 7 天");
  });
});
