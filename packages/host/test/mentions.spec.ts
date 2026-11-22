import { describe, expect, it } from "vitest";
import {
  MAX_DELEGATIONS_PER_TURN,
  parseDelegation,
  parseMentions,
  pickDelegation,
  type MentionCandidate,
} from "../src/mentions.js";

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

describe("委派：只认回复第一行开头的 @", () => {
  it("半角 @：认出目标，reason 是这一行原文", () => {
    expect(parseDelegation("@小周 帮我审一下这份稿子", group)).toEqual({
      id: "zhou",
      name: "小周",
      reason: "@小周 帮我审一下这份稿子",
    });
  });

  it("全角 ＠ 也算委派", () => {
    expect(parseDelegation("＠小李 你看下", group)?.id).toBe("li");
  });

  it("第一行前面有空行和缩进仍然认", () => {
    expect(parseDelegation("\n  \n   @小周 你看", group)).toEqual({
      id: "zhou",
      name: "小周",
      reason: "@小周 你看",
    });
  });

  it("第二行的 @ 不认：正文中间提到名字不该再花一轮钱", () => {
    expect(parseDelegation("先说一句\n@小周 你看", group)).toBeNull();
  });

  it("第一行中间/行首不是 @ 都不认", () => {
    expect(parseDelegation("我觉得可以 @小周 你看", group)).toBeNull();
    expect(parseDelegation("你好，@小周", group)).toBeNull();
  });

  it("长名字优先：@小周周 不会被当成 @小周", () => {
    const withLonger = [...group, { id: "zhouzhou", name: "小周周" }];
    expect(parseDelegation("@小周周 你看", withLonger)?.id).toBe("zhouzhou");
    // 与 parseMentions 同一份匹配：名单里只有「小周」时，@小周周 叫到小周
    expect(parseDelegation("@小周周 你看", group)?.id).toBe("zhou");
  });

  it("名单外的人不认", () => {
    expect(parseDelegation("@小王 你看", group)).toBeNull();
    expect(parseDelegation("@ 你看", group)).toBeNull();
  });

  it("空文本、纯空白、@ 在句尾都返回 null", () => {
    expect(parseDelegation("", group)).toBeNull();
    expect(parseDelegation("  \n\t\n", group)).toBeNull();
    expect(parseDelegation("@", group)).toBeNull();
  });

  it("reason 最多 160 个码点，且不切半个 emoji", () => {
    const hit = parseDelegation("@小周 " + "😀".repeat(200), group);
    expect(hit).not.toBeNull();
    expect([...(hit?.reason ?? "")]).toHaveLength(160);
    // 截断落在完整的码点上：末尾还是完整的 emoji，不是半个代理对
    expect(hit?.reason.endsWith("😀")).toBe(true);
    // 孤立代理会让 encodeURIComponent 抛错：这里顺带守住"没有切出半个字符"
    expect(() => encodeURIComponent(hit?.reason ?? "")).not.toThrow();
  });
});

describe("委派：谁来接手", () => {
  const base = {
    text: "@小周 你看",
    authorAgentId: "default",
    candidates: group,
    spoken: new Set<string>(["default"]),
    delegatedCount: 0,
  };

  it("普通情况下交给被 @ 的同事", () => {
    expect(pickDelegation(base)?.id).toBe("zhou");
  });

  it("不交给自己", () => {
    // HiBot 在第一行 @ 自己：这不是交接，是自言自语
    expect(pickDelegation({ ...base, text: "@HiBot 我自己来" })).toBeNull();
  });

  it("不交给本轮已经说过话的人", () => {
    expect(pickDelegation({ ...base, spoken: new Set(["default", "zhou"]) })).toBeNull();
  });

  it("单轮最多 2 次：到上限后谁都不交", () => {
    expect(pickDelegation({ ...base, delegatedCount: MAX_DELEGATIONS_PER_TURN - 1 })?.id).toBe("zhou");
    expect(pickDelegation({ ...base, delegatedCount: MAX_DELEGATIONS_PER_TURN })).toBeNull();
  });
});
