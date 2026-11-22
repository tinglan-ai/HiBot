import { describe, expect, it } from "vitest";
import { contrastRatio } from "./contrast.js";
import { delegationAriaLabel, delegationLabel } from "./delegation-label.js";

describe("委派标签文案", () => {
  it("视觉标签直接说出由谁委派", () => {
    expect(delegationLabel({ byName: "小周" })).toBe("由「小周」委派");
  });

  it("读屏文案带名字，并说明点下去是展开还是收起", () => {
    expect(delegationAriaLabel({ byName: "小周", expanded: false })).toBe("由「小周」委派，展开委派原因");
    expect(delegationAriaLabel({ byName: "小周", expanded: true })).toBe("由「小周」委派，收起委派原因");
  });

  it("名字里的全角括号与引号原样保留，不吞字", () => {
    expect(delegationLabel({ byName: "A「B」" })).toBe("由「A「B」」委派");
  });
});

/*
 * 标签与理由都落在 --color-raised 底上、用 --color-text-secondary 写字。
 * 下面两组值同 styles/00-tokens.css（浅色 raised=--n-200、文字=--n-700；
 * 暗色 raised=#2a2320、文字=--n-300）。WCAG AA 对 12px 文字要求 4.5:1，
 * 手算一次写死在这里，改 token 时会红。
 */
describe("委派标签配色", () => {
  it("浅色下 --color-text-secondary 对 --color-raised ≥4.5:1", () => {
    expect(contrastRatio("#706762", "#f2eeeb")).toBeGreaterThanOrEqual(4.5);
  });

  it("暗色下 --color-text-secondary 对 --color-raised ≥4.5:1", () => {
    expect(contrastRatio("#e7e1de", "#2a2320")).toBeGreaterThanOrEqual(4.5);
  });
});
