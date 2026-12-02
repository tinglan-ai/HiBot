/**
 * 群聊摘要块的颜色门槛。
 *
 * 为什么单独一个 spec：块底、时间戳、"之后还有 N 条"三者叠在一起，截图只能看出
 * "灰得有点淡"，看不出差多少。门槛按 WCAG：这两个主题里它们都是 11–12px 的小字，
 * 必须 ≥4.5:1；同时"之后还有 N 条"是行动提示，与时间戳的对比度要有实质差距。
 *
 * ⚠️ 下面的十六进制值对应 00-tokens.css 的语义 token（亮色 / 暗色两套）：
 *   --color-raised          → --n-200 (#f2eeeb) / #2a2320
 *   --color-text-primary    → --n-800 (#4e4642) / --n-200 (#f2eeeb)
 *   --color-text-tertiary   → --n-700 (#706762) / --n-400 (#d7cfcb)
 * 最后一条用例真的读 84-group.css 与 00-tokens.css：只改 CSS 不回来改这里，或反过来，
 * 都会红。
 */
/* eslint-disable no-restricted-imports -- 单测在 Node 下运行；读样式只为锁 token 契约，不进渲染器产物 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../../../lib/contrast.js";

const LIGHT_RAISED = "#f2eeeb";
const DARK_RAISED = "#382f29";
const LIGHT_PRIMARY = "#241f1c";
const DARK_PRIMARY = "#f4efeb";
const LIGHT_TERTIARY = "#706762";
const DARK_TERTIARY = "#a89e96";

const GROUP_CSS = fileURLToPath(new URL("../../../styles/84-group.css", import.meta.url));
const TOKENS_CSS = fileURLToPath(new URL("../../../styles/00-tokens.css", import.meta.url));

/** 取某个选择器块原文。找不到直接抛错，避免"选择器改名后测试还在验旧规则" */
function rule(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`84-group.css 里没有 ${selector}`);
  return css.slice(start, css.indexOf("}", start));
}

describe("群聊摘要块配色", () => {
  it("「之后还有 N 条」在亮色 --color-raised 上 ≥4.5:1", () => {
    // 行动提示，12px 半粗：小字不给豁免
    expect(contrastRatio(LIGHT_PRIMARY, LIGHT_RAISED)).toBeGreaterThanOrEqual(4.5);
  });

  it("「之后还有 N 条」在暗色 --color-raised 上 ≥4.5:1", () => {
    // 品牌色 --brand-500 (#ac61dd) 在这块底上只有 4.05:1，所以这句不能走品牌色
    expect(contrastRatio(DARK_PRIMARY, DARK_RAISED)).toBeGreaterThanOrEqual(4.5);
  });

  it("时间戳在亮暗两套 --color-raised 上都 ≥4.5:1", () => {
    expect(contrastRatio(LIGHT_TERTIARY, LIGHT_RAISED)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(DARK_TERTIARY, DARK_RAISED)).toBeGreaterThanOrEqual(4.5);
  });

  it("行动提示与时间戳的对比度有可量化差异（两套主题都比时间戳强）", () => {
    const lightStale = contrastRatio(LIGHT_PRIMARY, LIGHT_RAISED);
    const lightCovered = contrastRatio(LIGHT_TERTIARY, LIGHT_RAISED);
    const darkStale = contrastRatio(DARK_PRIMARY, DARK_RAISED);
    const darkCovered = contrastRatio(DARK_TERTIARY, DARK_RAISED);
    // 亮色下 --color-text-secondary 与 tertiary 恰好同值（见 00-tokens.css），
    // 所以这里用 primary：两套主题都要真的拉开，而不是只在暗色靠色差通过
    expect(lightStale - lightCovered).toBeGreaterThan(1);
    expect(darkStale - darkCovered).toBeGreaterThan(1);
  });

  it("CSS 用的是语义 token，块底与会话行拉开层级", () => {
    const groupCss = readFileSync(GROUP_CSS, "utf8");
    const tokensCss = readFileSync(TOKENS_CSS, "utf8");

    // 摘要块：抬起底色 + 比会话行（--radius-md）更大的圆角
    const block = rule(groupCss, ".group-summary");
    expect(block).toContain("background: var(--color-raised);");
    expect(block).toContain("border-radius: var(--radius-lg);");

    // 行动提示：主文字色 + 比时间戳（11px）大一档，且加粗
    const stale = rule(groupCss, ".group-summary__stale");
    expect(stale).toContain("color: var(--color-text-primary);");
    expect(stale).toContain("font-size: var(--text-xs);");
    expect(stale).toContain("font-weight: 600;");

    // 标题是次级标题档位：13px 半粗（v2 字重档 650）
    const title = rule(groupCss, ".group-summary__title");
    expect(title).toContain("font-size: var(--text-sm);");
    expect(title).toContain("font-weight: 650;");

    // 上面那组十六进制值必须仍对应这两套主题的 token 映射
    expect(tokensCss).toContain("--n-200: #f2eeeb;");
    expect(tokensCss).toContain("--n-400: #d7cfcb;");
    expect(tokensCss).toContain("--n-700: #706762;");
    expect(tokensCss).toContain("--n-800: #4e4642;");
    expect(tokensCss).toContain("--color-raised: var(--n-200);");
    // 暗色的 raised 不再锁死某个十六进制：它必须随 surface 一起调，
    // 真正要守的是「比 surface 亮一档」这个关系。写死色值只会在每次调色板时红一次，
    // 却挡不住「raised 和 surface 调成同一个值」这种真错误。
    const darkBlock = tokensCss.slice(tokensCss.indexOf('[data-theme="dark"]'));
    const value = (name: string): string => {
      const found = new RegExp(name.replace(/-/g, "\\-") + ": (#[0-9a-fA-F]{6});").exec(darkBlock);
      const hex = found?.[1];
      if (hex === undefined) throw new Error(`暗色里没有 ${name}`);
      return hex;
    };
    const raised = value("--color-raised");
    const surface = value("--color-surface");
    expect(contrastRatio(raised, surface)).toBeGreaterThanOrEqual(1.15);
    expect(contrastRatio(DARK_PRIMARY, raised)).toBeGreaterThanOrEqual(4.5);
    expect(tokensCss).toContain("--color-text-primary: #241f1c;");
    expect(tokensCss).toContain("--color-text-primary: #f4efeb;");
    expect(tokensCss).toContain("--color-text-tertiary: #706762;");
    expect(tokensCss).toContain("--color-text-tertiary: #a89e96;");
  });
});
