import { describe, expect, it } from "vitest";
import { cronPreview, describeOrDefault, formatWhen } from "./rules-section.js";

/**
 * 「定时规则」区里那两个纯函数。
 *
 * 单独拆出来测是因为它们答的正是用户唯一能核对的两句话：
 * 「下次运行：明天 09:00」和「每天 09:00」。这两句错了，用户会以为规则设好了，
 * 而它其实在错的时间跑（或者根本不跑）——这种错在界面上看不出来。
 */

describe("formatWhen", () => {
  const now = new Date(2026, 2, 5, 10, 30, 0, 0); // 2026-03-05 周四 10:30

  it("当天就是今天", () => {
    expect(formatWhen(new Date(2026, 2, 5, 21, 5, 0, 0), now)).toBe("今天 21:05");
  });

  it("第二天是明天", () => {
    expect(formatWhen(new Date(2026, 2, 6, 9, 0, 0, 0), now)).toBe("明天 09:00");
  });

  it("第三天是后天", () => {
    expect(formatWhen(new Date(2026, 2, 7, 9, 0, 0, 0), now)).toBe("后天 09:00");
  });

  it("一周之内说周几", () => {
    // 2026-03-09 是周一
    expect(formatWhen(new Date(2026, 2, 9, 9, 0, 0, 0), now)).toBe("周一 09:00");
  });

  it("超过一周给日期，不给一个算不出来的周几", () => {
    expect(formatWhen(new Date(2026, 3, 1, 9, 0, 0, 0), now)).toBe("4 月 1 日 09:00");
  });

  it("跨月也按日历日算：月底到月初是明天，不是「三天后」", () => {
    const lastDay = new Date(2026, 2, 31, 23, 0, 0, 0);
    expect(formatWhen(new Date(2026, 3, 1, 9, 0, 0, 0), lastDay)).toBe("明天 09:00");
  });
});

describe("cronPreview", () => {
  const now = new Date(2026, 2, 5, 10, 30, 0, 0);

  it("合法的写法直接说清下次什么时候", () => {
    const preview = cronPreview("0 9 * * *", now);
    expect(preview.ok).toBe(true);
    expect(preview.text).toBe("下次运行：明天 09:00");
  });

  it("今天还没到点就是今天", () => {
    expect(cronPreview("0 21 * * *", now).text).toBe("下次运行：今天 21:00");
  });

  it("段数不对：说清要 5 段，而不是一句「无效」", () => {
    const preview = cronPreview("0 9 * *", now);
    expect(preview.ok).toBe(false);
    expect(preview.text).toContain("5 段");
  });

  it("自然语言不是 cron：同样归到「看不懂」", () => {
    expect(cronPreview("每天早上九点", now).ok).toBe(false);
  });

  it("永远不会到的日期单独说：这跟写错字段值不是一回事", () => {
    const preview = cronPreview("0 0 30 2 *", now);
    expect(preview.ok).toBe(false);
    expect(preview.text).toContain("永远不会到");
  });
});

describe("describeOrDefault", () => {
  it("常见写法翻成一句人话", () => {
    expect(describeOrDefault("0 9 * * *")).toBe("每天 09:00");
  });

  it("看不懂时把用户写的原样带上，他才知道自己在哪手滑", () => {
    expect(describeOrDefault("0 9 * *")).toContain("0 9 * *");
  });
});
