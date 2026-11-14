import { describe, expect, it } from "vitest";
import { exportFileName, sessionTitle } from "./sessions.js";

describe("会话标题", () => {
  it("有标题就原样显示，首尾空格裁掉", () => {
    expect(sessionTitle({ title: "  帮我把周报整理一下  " })).toBe("帮我把周报整理一下");
  });

  it("标题为空或全是空格时兜底成「新对话」", () => {
    expect(sessionTitle({ title: null })).toBe("新对话");
    expect(sessionTitle({ title: "" })).toBe("新对话");
    expect(sessionTitle({ title: "   " })).toBe("新对话");
  });

  it("还没拿到会话详情时不空着，也显示「新对话」", () => {
    expect(sessionTitle(null)).toBe("新对话");
  });

  it("超过 30 字截断并加省略号", () => {
    const long = "字".repeat(31);
    expect(sessionTitle({ title: long })).toBe(`${"字".repeat(30)}…`);
  });

  it("正好 30 字不截：截断只是兜底，不该动本来就放得下的标题", () => {
    const fit = "字".repeat(30);
    expect(sessionTitle({ title: fit })).toBe(fit);
  });
});

describe("导出文件名", () => {
  it("普通标题补上 .md", () => {
    expect(exportFileName("周报讨论")).toBe("周报讨论.md");
  });

  it("去掉 Windows 非法字符，控制字符也不留", () => {
    expect(exportFileName('a<b>c:d"e/f\\g|h?i*j')).toBe("abcdefghij.md");
    expect(exportFileName("周\u0000报\u001f")).toBe("周报.md");
  });

  it("空标题、全空白、全是非法字符都兜底成「对话」", () => {
    expect(exportFileName(null)).toBe("对话.md");
    expect(exportFileName("")).toBe("对话.md");
    expect(exportFileName("   ")).toBe("对话.md");
    expect(exportFileName("///")).toBe("对话.md");
  });

  it("结尾的点和空格去掉：Windows 会静默吞掉，留着就和显示的名字对不上", () => {
    expect(exportFileName("周报. ")).toBe("周报.md");
  });

  it("标题自带 .md 时不叠第二层", () => {
    expect(exportFileName("周报.md")).toBe("周报.md");
  });
});
