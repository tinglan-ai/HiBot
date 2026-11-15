import { describe, expect, it } from "vitest";
import { applyMention, matchMentionTargets, mentionQueryAt, type MentionTarget } from "./mentions.js";

const TEAM: MentionTarget[] = [
  { id: "a", name: "小周", emoji: "🐣" },
  { id: "b", name: "HiBot", emoji: "🤖" },
  { id: "c", name: "老李", emoji: "🧔" },
];

describe("mentionQueryAt", () => {
  it("光标紧跟在 @ 后面时 query 为空（刚打出 @）", () => {
    expect(mentionQueryAt("@", 1)).toEqual({ query: "", start: 0, end: 1 });
  });

  it("句中打了一半的名字也能认", () => {
    expect(mentionQueryAt("你好 @小", 5)).toEqual({ query: "小", start: 3, end: 5 });
  });

  it("遇到空白就断：名字打完敲空格后候选该消失", () => {
    expect(mentionQueryAt("@小周 你好", 6)).toBeNull();
  });

  it("换行也断", () => {
    expect(mentionQueryAt("@小\n周", 4)).toBeNull();
  });

  it("全角 ＠ 也认（中文输入法打出来的那个）", () => {
    expect(mentionQueryAt("＠小", 2)).toEqual({ query: "小", start: 0, end: 2 });
  });

  it("光标在 @ 之前时不联想", () => {
    expect(mentionQueryAt("@小周", 0)).toBeNull();
  });

  it("两个 @ 取光标前最近的那个", () => {
    expect(mentionQueryAt("@小 @老", 5)).toEqual({ query: "老", start: 3, end: 5 });
  });

  it("光标越界时按文本长度截断，不抛异常", () => {
    expect(mentionQueryAt("@小", 99)).toEqual({ query: "小", start: 0, end: 2 });
  });
});

describe("matchMentionTargets", () => {
  it("空 query 列出全部，保持群成员顺序", () => {
    expect(matchMentionTargets(TEAM, "").map((t) => t.name)).toEqual(["小周", "HiBot", "老李"]);
  });

  it("按前缀筛，不是包含", () => {
    expect(matchMentionTargets(TEAM, "小").map((t) => t.name)).toEqual(["小周"]);
    expect(matchMentionTargets(TEAM, "周")).toEqual([]);
  });

  it("英文名字大小写不敏感", () => {
    expect(matchMentionTargets(TEAM, "hib").map((t) => t.name)).toEqual(["HiBot"]);
  });

  it("没有匹配就返回空数组（界面据此隐藏列表）", () => {
    expect(matchMentionTargets(TEAM, "张三")).toEqual([]);
  });

  it("不修改传入的数组", () => {
    const input = [...TEAM];
    matchMentionTargets(input, "");
    expect(input.map((t) => t.name)).toEqual(["小周", "HiBot", "老李"]);
  });
});

describe("applyMention", () => {
  it("补在光标处并留一个空格", () => {
    const range = mentionQueryAt("你好 @小", 5)!;
    expect(applyMention("你好 @小", range, "小周")).toEqual({ text: "你好 @小周 ", caret: 7 });
  });

  it("保留 @ 后面的原文", () => {
    const range = mentionQueryAt("@老 今天几点", 2)!;
    expect(applyMention("@老 今天几点", range, "老李").text).toBe("@老李  今天几点");
  });

  it("光标落在名字后面，接着打字不会粘住", () => {
    const range = mentionQueryAt("@H", 2)!;
    const result = applyMention("@H", range, "HiBot");
    expect(result.text).toBe("@HiBot ");
    expect(result.text.slice(result.caret)).toBe("");
  });
});
