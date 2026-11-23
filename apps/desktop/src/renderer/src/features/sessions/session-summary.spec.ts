import { describe, expect, it } from "vitest";
import { sessionSummaryText } from "./session-summary.js";

/**
 * 渲染器读摘要的唯一一条规则：有就画、没有就不画。
 *
 * 值得单独验的原因是"没有"有好几种来源——老会话没有这一列、宿主还没接线、
 * 库里存了一段空白、字段类型被别的写入方弄成了数字。它们都该退化成"不画那一行"，
 * 而不是画出空白、也不是让面板整块炸掉。
 */
describe("sessionSummaryText", () => {
  it("有摘要就原样返回（首尾空白去掉）", () => {
    expect(sessionSummaryText({ summary: "帮他看目录「D:\\项目」" })).toBe("帮他看目录「D:\\项目」");
    expect(sessionSummaryText({ summary: "  帮他看目录  " })).toBe("帮他看目录");
  });

  it("没有摘要的四种来源都返回 null", () => {
    // 老会话：字段存在但是 null
    expect(sessionSummaryText({ summary: null })).toBeNull();
    // 宿主还没接线：字段根本不存在
    expect(sessionSummaryText({ id: "s1", title: "新对话" })).toBeNull();
    // 空白摘要：库里不该有，但别的写入方可能塞进来
    expect(sessionSummaryText({ summary: "  \n " })).toBeNull();
    // 类型不对：手改过的库 / 换了实现的对端
    expect(sessionSummaryText({ summary: 42 })).toBeNull();
  });

  it("不是对象也不崩", () => {
    expect(sessionSummaryText(null)).toBeNull();
    expect(sessionSummaryText(undefined)).toBeNull();
    expect(sessionSummaryText("帮他看目录")).toBeNull();
  });
});
