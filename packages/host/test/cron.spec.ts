import { describe, expect, it } from "vitest";
import {
  describeCron,
  isMissedTooLong,
  nextRunAfter,
  parseCron,
  type CronSpec,
} from "../src/rules.js";

/** 本地时间构造。全部断言都按本机时区写，换一台机器（换个时区）不会红 */
function at(year: number, month: number, day: number, hour = 0, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

/** "2026-03-05 09:00"。断言用字符串：失败时一眼看得出差在哪一天，而 Date 对象只印一个时区串 */
function show(date: Date | null): string {
  if (date === null) return "null";
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;
}

/** 测试里用到的表达式都该是合法的；拿到 null 说明这条测试自己写错了，直接炸出来 */
function specOf(expr: string): CronSpec {
  const spec = parseCron(expr);
  if (spec === null) throw new Error(`测试用的 cron 应该合法：${expr}`);
  return spec;
}

describe("parseCron", () => {
  it("五段、星号、单值：每天 9 点", () => {
    const spec = specOf("0 9 * * *");
    expect(spec.minutes).toEqual([0]);
    expect(spec.hours).toEqual([9]);
    expect(spec.daysOfMonth).toHaveLength(31);
    expect(spec.months).toHaveLength(12);
    expect(spec.daysOfWeek).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(spec.dayOfMonthRestricted).toBe(false);
    expect(spec.dayOfWeekRestricted).toBe(false);
  });

  it("步长：*/15 是 0/15/30/45，不是 1/16/31/46", () => {
    expect(specOf("*/15 * * * *").minutes).toEqual([0, 15, 30, 45]);
  });

  it("范围：工作日 1-5", () => {
    expect(specOf("0 9 * * 1-5").daysOfWeek).toEqual([1, 2, 3, 4, 5]);
  });

  it("范围带步长：0-30/10", () => {
    expect(specOf("0-30/10 9 * * *").minutes).toEqual([0, 10, 20, 30]);
  });

  it("逗号列表：5,10,20 分钟，8 点与 20 点", () => {
    const spec = specOf("5,10,20 8,20 * * *");
    expect(spec.minutes).toEqual([5, 10, 20]);
    expect(spec.hours).toEqual([8, 20]);
  });

  it("星期 7 归一成 0（周日）", () => {
    expect(specOf("0 9 * * 7").daysOfWeek).toEqual([0]);
    expect(specOf("0 9 * * 0").daysOfWeek).toEqual([0]);
  });

  it("星期 0-7 去重后只剩 7 个值，等于没限定", () => {
    const spec = specOf("0 9 * * 0-7");
    expect(spec.daysOfWeek).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(spec.dayOfWeekRestricted).toBe(false);
  });

  it("1-31 与 * 等价，不算限定日（否则 2 月会整月不跑）", () => {
    const spec = specOf("0 9 1-31 * *");
    expect(spec.dayOfMonthRestricted).toBe(false);
    expect(spec.dayOfMonthRestricted).toBe(false);
  });

  it("段数不对（4 段 / 6 段）一律看不懂", () => {
    expect(parseCron("0 9 * *")).toBeNull();
    expect(parseCron("0 0 9 * * *")).toBeNull();
    expect(parseCron("")).toBeNull();
  });

  it("超范围的值拒绝：分 60、时 24、日 32、月 13、周 8", () => {
    expect(parseCron("60 9 * * *")).toBeNull();
    expect(parseCron("0 24 * * *")).toBeNull();
    expect(parseCron("0 9 32 * *")).toBeNull();
    expect(parseCron("0 9 * 13 *")).toBeNull();
    expect(parseCron("0 9 * * 8")).toBeNull();
  });

  it("看不懂的写法一律 null，不猜：非数字、倒序范围、零步长、单值带步长", () => {
    expect(parseCron("abc 9 * * *")).toBeNull();
    expect(parseCron("5-1 * * * *")).toBeNull();
    expect(parseCron("*/0 * * * *")).toBeNull();
    expect(parseCron("5/2 * * * *")).toBeNull();
    expect(parseCron("0 9 * * MON")).toBeNull();
  });

  it("多余的空白照收，段之间只认空白分隔", () => {
    expect(parseCron("  0  9 * * *  ")).toEqual(specOf("0 9 * * *"));
  });
});

describe("nextRunAfter", () => {
  it("每小时整点：10:30 之后是 11:00", () => {
    expect(show(nextRunAfter(specOf("0 * * * *"), at(2026, 3, 5, 10, 30)))).toBe("2026-03-05 11:00");
  });

  it("每天固定点：今天还没到就跑今天", () => {
    expect(show(nextRunAfter(specOf("0 9 * * *"), at(2026, 3, 5, 8, 0)))).toBe("2026-03-05 09:00");
  });

  it("每天固定点：今天已过就跑明天", () => {
    expect(show(nextRunAfter(specOf("0 9 * * *"), at(2026, 3, 5, 10, 0)))).toBe("2026-03-06 09:00");
  });

  it("严格晚于 from：正好在触发点上要往后推到下一次", () => {
    expect(show(nextRunAfter(specOf("0 9 * * *"), at(2026, 3, 5, 9, 0)))).toBe("2026-03-06 09:00");
    expect(show(nextRunAfter(specOf("* * * * *"), at(2026, 3, 5, 10, 30)))).toBe("2026-03-05 10:31");
  });

  it("秒和毫秒被归零：10:30:45.123 的下一次是 10:31:00", () => {
    const from = new Date(2026, 2, 5, 10, 30, 45, 123);
    expect(show(nextRunAfter(specOf("* * * * *"), from))).toBe("2026-03-05 10:31");
  });

  it("每周一：周三出发，落到下周一 9 点", () => {
    // 2026-03-03 是周二，3-09 是周一
    expect(show(nextRunAfter(specOf("0 9 * * 1"), at(2026, 3, 3, 10, 0)))).toBe("2026-03-09 09:00");
  });

  it("每月 1 号：月中出发落到下月 1 号零点", () => {
    expect(show(nextRunAfter(specOf("0 0 1 * *"), at(2026, 3, 15, 12, 0)))).toBe("2026-04-01 00:00");
  });

  it("跨年：6 月出发落到明年 1 月 1 日", () => {
    expect(show(nextRunAfter(specOf("0 0 1 1 *"), at(2026, 6, 1, 0, 0)))).toBe("2027-01-01 00:00");
  });

  it("闰年 2 月 29 日：2026 年出发落到 2028 年（中间两年没有 29 号）", () => {
    expect(show(nextRunAfter(specOf("0 0 29 2 *"), at(2026, 3, 1, 0, 0)))).toBe("2028-02-29 00:00");
  });

  it("每 15 分钟：10:07 之后是 10:15", () => {
    expect(show(nextRunAfter(specOf("*/15 * * * *"), at(2026, 3, 5, 10, 7)))).toBe("2026-03-05 10:15");
  });

  it("日与周都限定时取并集：每月 1 号或每周一，先到哪个算哪个", () => {
    // 2026-03-03 是周二；3-09 是周一，3-01（周日）已经过去
    expect(show(nextRunAfter(specOf("0 9 1 * 1"), at(2026, 3, 3, 10, 0)))).toBe("2026-03-09 09:00");
  });

  it("永远不会发生的日子返回 null：2 月 30 日", () => {
    expect(nextRunAfter(specOf("0 0 30 2 *"), at(2026, 1, 1, 0, 0))).toBeNull();
  });

  it("月末出发跨月不溢出：1 月 31 日的「每月 1 号」落到 2 月 1 日", () => {
    expect(show(nextRunAfter(specOf("0 0 1 * *"), at(2026, 1, 31, 23, 0)))).toBe("2026-02-01 00:00");
  });
});

/** isMissedTooLong 的固定场景：3 月 5 日 9:00 那次没跑成，现在几点了 */
function sameDayAt(hour: number, minute = 0): Date {
  return new Date(2026, 2, 5, hour, minute, 0, 0);
}

describe("isMissedTooLong", () => {
  const missed = sameDayAt(9);

  it("超过 2 小时算错过", () => {
    expect(isMissedTooLong(missed, sameDayAt(12, 1))).toBe(true);
  });

  it("不到 2 小时仍然补跑", () => {
    expect(isMissedTooLong(missed, sameDayAt(10))).toBe(false);
  });

  it("正好 2 小时不算超过：边界上宁可补跑", () => {
    expect(isMissedTooLong(missed, sameDayAt(11))).toBe(false);
  });
});

describe("describeCron", () => {
  it("常见的三种写法各给一句人话", () => {
    expect(describeCron("0 9 * * *")).toBe("每天 09:00");
    expect(describeCron("30 8 * * 1")).toBe("每周一 08:30");
    expect(describeCron("0 9 1 * *")).toBe("每月 1 号 09:00");
  });

  it("每周多天用顿号连起来", () => {
    expect(describeCron("0 9 * * 1,3")).toBe("每周一、三 09:00");
  });

  it("每 15 分钟说成「每小时的第几分」", () => {
    expect(describeCron("*/15 * * * *")).toBe("每小时的第 00、15、30、45 分钟");
  });

  it("看不懂的原样还回去：界面上显示用户自己写的那串，比一句「无效」更能帮他找错", () => {
    expect(describeCron("每天九点")).toBe("每天九点");
  });
});
