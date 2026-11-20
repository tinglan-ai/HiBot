import { describe, expect, it } from "vitest";
import { contrastRatio, parseColor, relativeLuminance } from "./contrast.js";

describe("对比度", () => {
  it("解析三种颜色写法：#rgb / #rrggbb / rgb()", () => {
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseColor("#130e0c")).toEqual({ r: 19, g: 14, b: 12 });
    expect(parseColor("rgb(18 14 12)")).toEqual({ r: 18, g: 14, b: 12 });
    expect(parseColor("rgba(18, 14, 12 / 0.5)")).toEqual({ r: 18, g: 14, b: 12 });
  });

  it("认不出的颜色要抛错，不许静默返回一个默认色", () => {
    // 静默返回黑/白会让对比度算出一个假数字，而这条函数存在的意义就是"别给假数字"
    expect(() => parseColor("oklch(0.7 0.1 200)")).toThrow();
    expect(() => parseColor("nope")).toThrow();
  });

  it("端点值：同色 1:1、黑白 21:1", () => {
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
  });

  it("相对亮度：纯黑 0、纯白 1", () => {
    expect(relativeLuminance("#000000")).toBeCloseTo(0, 5);
    expect(relativeLuminance("#ffffff")).toBeCloseTo(1, 5);
  });

  it("深浅两个方向对称（谁作前景不影响比值）", () => {
    expect(contrastRatio("#130e0c", "#faf7f5")).toBeCloseTo(contrastRatio("#faf7f5", "#130e0c"), 10);
  });

  it("能抓出这一轮修的那两处低对比度（回归锚点）", () => {
    // 首屏骨架：rgb(127 118 112 / 14%) 叠在 #130e0c 上 ≈ #241e1b，实测约 1.2:1
    expect(contrastRatio("#241e1b", "#130e0c")).toBeLessThan(1.5);
    // 修好之后的骨架块：暗色下 ≈ #6b6156（实测 3.17:1），它是非文本图形，门槛 3:1
    expect(contrastRatio("#6b6156", "#130e0c")).toBeGreaterThan(3);
    // 顺带把"更黑一档不行"记住：#3a322e 只有 1.53:1，视觉上等于没画
    expect(contrastRatio("#3a322e", "#130e0c")).toBeLessThan(2);
  });
});
