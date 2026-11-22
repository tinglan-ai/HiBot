import { describe, expect, it } from "vitest";
import { outputHeader } from "./output-header.js";

/**
 * 这一行的核心是"读失败时没有数字"：0 与旧值都不许出现。
 * 反方向也要钉住——真的读到空输出时必须写 0，不能把"确实没有"也藏掉。
 */
describe("任务输出标题", () => {
  it("还没读到：不渲染这一行，0 与旧值都不给", () => {
    expect(outputHeader({ loading: true, error: null, lines: 0, bytes: 0 })).toEqual({ show: false, text: "" });
    expect(outputHeader({ loading: true, error: null, lines: 9, bytes: 512 })).toEqual({ show: false, text: "" });
  });

  it("读取失败：整行消失，错误由下面的说明负责", () => {
    expect(outputHeader({ loading: false, error: "网络断了", lines: 0, bytes: 0 })).toEqual({ show: false, text: "" });
    expect(outputHeader({ loading: false, error: "网络断了", lines: 12, bytes: 4096 })).toEqual({
      show: false,
      text: "",
    });
  });

  it("读到了但确实没有输出：0 行 0 字节是事实，要写出来", () => {
    expect(outputHeader({ loading: false, error: null, lines: 0, bytes: 0 })).toEqual({
      show: true,
      text: "最新 0 行 · 0 字节",
    });
  });

  it("读到了有内容：行数与字节数照实写", () => {
    expect(outputHeader({ loading: false, error: null, lines: 3, bytes: 128 })).toEqual({
      show: true,
      text: "最新 3 行 · 128 字节",
    });
  });
});
