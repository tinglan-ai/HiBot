import { describe, expect, it } from "vitest";
import { briefError } from "./error.js";

describe("错误条上的简短原因", () => {
  it("只取第一行：整段 HTML/堆栈不该把输入框挤出屏幕", () => {
    expect(briefError("网关返回 500\n<html>...很长...</html>")).toBe("网关返回 500");
  });

  it("按码点截断，不切出半个 emoji", () => {
    const text = "🙂".repeat(10);
    const clipped = briefError(text, 3);
    expect(clipped).toBe("🙂🙂🙂…");
  });

  it("全是空白行时退回原文，不返回空字符串", () => {
    expect(briefError("\n\n真正的错误在下面")).toBe("真正的错误在下面");
  });
});
