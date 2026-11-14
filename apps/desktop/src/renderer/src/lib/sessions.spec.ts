import { describe, expect, it } from "vitest";
import { sessionTitle } from "./sessions.js";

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
