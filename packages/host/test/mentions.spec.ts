import { describe, expect, it } from "vitest";
import { parseMentions, type MentionCandidate } from "../src/mentions.js";

/** 一个三人群：主 Bot「HiBot」、「小周」、「小李」 */
const group: MentionCandidate[] = [
  { id: "default", name: "HiBot" },
  { id: "zhou", name: "小周" },
  { id: "li", name: "小李" },
];

describe("点名：@ 谁，谁先开口", () => {
  it("单点名只返回被点的那个人", () => {
    expect(parseMentions("@小周 你看下这个方案", group)).toEqual(["zhou"]);
  });

  it("双点名按 candidates 的顺序返回，不按句子里出现的先后", () => {
    // 句子里小李先出现，但参与者列表里小周在前：谁先说由列表决定，不由措辞决定
    expect(parseMentions("@小李 @小周 一起看", group)).toEqual(["zhou", "li"]);
  });

  it("长名字优先：@小周周 不会被当成 @小周", () => {
    const withLonger = [...group, { id: "zhouzhou", name: "小周周" }];
    expect(parseMentions("@小周周 你看", withLonger)).toEqual(["zhouzhou"]);
    // 名单里只有「小周」时，「@小周周」按「叫小周」处理：
    // 中文里 @ 后面不补空格是常态，要求分隔符等于让点名在中文里基本用不了
    expect(parseMentions("@小周周 你看", group)).toEqual(["zhou"]);
    // 「@小周你好」这种不加分隔的写法必须认得出：这是最常见的用法
    expect(parseMentions("@小周你好，看下这个", group)).toEqual(["zhou"]);
  });

  it("全角 ＠ 也算点名", () => {
    expect(parseMentions("＠小周 看一下", group)).toEqual(["zhou"]);
  });

  it("＠ 后面是空格、换行或句尾都不算点名", () => {
    expect(parseMentions("@ 小周", group)).toEqual([]);
    expect(parseMentions("@", group)).toEqual([]);
    expect(parseMentions("价格是 5 @\n小周", group)).toEqual([]);
  });

  it("点一个不在名单里的名字返回空", () => {
    expect(parseMentions("@小王 在吗", group)).toEqual([]);
  });

  it("同名的两个人都命中，且按 candidates 顺序", () => {
    const dup: MentionCandidate[] = [
      { id: "a1", name: "小周" },
      { id: "a2", name: "小周" },
    ];
    expect(parseMentions("@小周 在吗", dup)).toEqual(["a1", "a2"]);
    // 点两次同一个名字也不重复返回
    expect(parseMentions("@小周 @小周 在吗", dup)).toEqual(["a1", "a2"]);
  });

  it("名字里带标点也能点名", () => {
    const punct: MentionCandidate[] = [{ id: "data", name: "小周-数据" }];
    expect(parseMentions("@小周-数据 你跑一下", punct)).toEqual(["data"]);
  });

  it("句子中间和句尾都能点名", () => {
    expect(parseMentions("麻烦@小周 看一下", group)).toEqual(["zhou"]);
    expect(parseMentions("麻烦看一下@小周", group)).toEqual(["zhou"]);
  });
});
