import { describe, expect, it } from "vitest";
import { rankItems, scoreItem, type RankableItem } from "./command-rank.js";

/**
 * 命令面板排序的口径。
 *
 * 面板里"回车就跑第一条"，所以这里的每一条断言都直接决定按回车会发生什么：
 * 层级排错 = 用户想开设置却新建了一个对话。
 */
const item = (title: string, keywords?: readonly string[]): RankableItem =>
  keywords === undefined ? { title } : { title, keywords };
const titles = (items: readonly RankableItem[]): string[] => items.map((one) => one.title);

describe("rankItems", () => {
  it("完全匹配 > 前缀 > 包含 > 模糊", () => {
    // 「设备重置」只在"设…置"上按顺序出现过，属于模糊兜底
    const items = [item("设备重置"), item("打开设置"), item("设置面板"), item("设置")];
    expect(titles(rankItems(items, "设置"))).toEqual(["设置", "设置面板", "打开设置", "设备重置"]);
  });

  it("空查询返回全部，且保持原来的分组顺序", () => {
    const items = [item("设备重置"), item("打开设置"), item("设置面板")];
    expect(titles(rankItems(items, ""))).toEqual(["设备重置", "打开设置", "设置面板"]);
    // 只有空白也当空查询：不然用户敲进一个空格，整张列表会突然空掉
    expect(titles(rankItems(items, "   "))).toEqual(["设备重置", "打开设置", "设置面板"]);
  });

  it("大小写不敏感", () => {
    const items = [item("新建 Bot"), item("打开设置")];
    expect(titles(rankItems(items, "bOt"))).toEqual(["新建 Bot"]);
    expect(titles(rankItems(items, "BOT"))).toEqual(["新建 Bot"]);
  });

  it("关键词也能命中，但排在标题命中之后", () => {
    const needsYou = item("打开「需要你」", ["审批", "待办"]);
    const direct = item("审批中心");
    expect(scoreItem(needsYou, "审批")).toBeGreaterThan(0);
    expect(titles(rankItems([needsYou, direct], "审批"))).toEqual(["审批中心", "打开「需要你」"]);
  });

  it("中文不拆词：两个字分开出现不算命中", () => {
    // 「今天审稿」「批准请求」各自只含一个字；拆词匹配会把它们都算命中，回车就点错
    const items = [item("今天审稿"), item("批准请求"), item("看审批记录")];
    expect(titles(rankItems(items, "审批"))).toEqual(["看审批记录"]);
  });

  it("同分保持入参顺序（稳定）", () => {
    const prefix = [item("打开任务中心"), item("打开需要你"), item("打开设置")];
    expect(titles(rankItems(prefix, "打开"))).toEqual(["打开任务中心", "打开需要你", "打开设置"]);
    const contains = [item("去任务中心"), item("看任务列表")];
    expect(titles(rankItems(contains, "任务"))).toEqual(["去任务中心", "看任务列表"]);
  });

  it("不命中的直接滤掉", () => {
    expect(rankItems([item("打开设置"), item("新建对话")], "任务")).toEqual([]);
  });

  it("输入里带首尾空白不影响结果", () => {
    expect(titles(rankItems([item("设置面板")], "  设置  "))).toEqual(["设置面板"]);
  });
});
