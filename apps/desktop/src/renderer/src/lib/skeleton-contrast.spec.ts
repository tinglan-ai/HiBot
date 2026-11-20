/**
 * 首屏骨架（index.html 里那段内联 <style>）的配色门槛。
 *
 * 为什么单独一个 spec：骨架只在 React 第一次提交之前出现几百毫秒，截图只能看出
 * "暗色像空白"，看不出"差多少"。门槛按 WCAG：正文文字 4.5:1；骨架块是非文本图形 3:1。
 *
 * ⚠️ 两处同一个值：下面这些十六进制值**同时**写在
 * `apps/desktop/src/renderer/index.html` 的内联 CSS 里。那段 CSS 不能搬进样式表，
 * 因为首帧之前入口包还没下载、解析、执行，骨架必须由 HTML 自己带出来。
 * 所以改颜色必须两处一起改；最后一条用例会真的读 index.html 校验，只改一边会红。
 */
import { describe, expect, it } from "vitest";
// ?raw 由 Vite 在构建/测试时内联成字符串：渲染器没有 Node 环境，不能 import node:fs
import indexHtml from "../../index.html?raw";
import { contrastRatio } from "./contrast.js";

/** 与 index.html 内联 CSS 一一对应；改这里就要改那边（反之亦然） */
const DARK_BG = "#130e0c";
const DARK_BLOCK = "#6b6156";
const DARK_TEXT = "#f2eeeb";
const LIGHT_BG = "#faf7f5";
const LIGHT_BLOCK = "#e7e1de";
const LIGHT_TEXT = "#4e4642";

describe("首屏骨架配色", () => {
  it("暗色骨架块是实色，非文本图形 ≥3:1", () => {
    // 半透明的 rgb(127 118 112 / 14%) 叠在 #130e0c 上只有 1.15:1——暗色下整屏像空白
    expect(contrastRatio(DARK_BLOCK, DARK_BG)).toBeGreaterThanOrEqual(3);
  });

  it("暗色下的启动文字 ≥4.5:1（对页面底色和它实际所在的块都要过）", () => {
    // 这两句 DOM 上落在 .boot-skeleton__block--body 里：块改成实色后，真实背景是
    // #6b6156 而不是窗口底色 #130e0c。只测窗口底色会得出 16.6:1 的假安全数，
    // 实际只有 5.25:1——所以两条都要断。
    expect(contrastRatio(DARK_TEXT, DARK_BG)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(DARK_TEXT, DARK_BLOCK)).toBeGreaterThanOrEqual(4.5);
  });

  it("亮色骨架块在 1.1–1.8:1 之间：看得见，又不能像内容一样抢眼", () => {
    // 任务卡的目标区间是 1.2–1.6；这里放宽到 1.1–1.8 作为护栏，
    // 掉到 1.1 以下就是"又看不见了"，超过 1.8 就是骨架比内容还重。
    const ratio = contrastRatio(LIGHT_BLOCK, LIGHT_BG);
    expect(ratio).toBeGreaterThanOrEqual(1.1);
    expect(ratio).toBeLessThanOrEqual(1.8);
  });

  it("亮色下的启动文字 ≥4.5:1（同一块背景上也要过）", () => {
    expect(contrastRatio(LIGHT_TEXT, LIGHT_BG)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(LIGHT_TEXT, LIGHT_BLOCK)).toBeGreaterThanOrEqual(4.5);
  });

  it("内联 CSS 同时认 data-theme 的浅/深两态，浅色不会被系统深色覆盖", () => {
    /*
     * 文本级校验：真渲染由 e2e/skeleton-theme.spec.ts 用两个交叉组合覆盖
     * （ui.json 深 + 系统浅、ui.json 浅 + 系统深）。这里只保证选择器没写回"只认系统偏好"。
     */
    // 1) 显式两态都必须是根级选择器：data-theme 由 preload 写在 <html> 上
    expect(indexHtml).toContain(':root[data-theme="dark"] .boot-skeleton__row');
    expect(indexHtml).toContain(':root[data-theme="dark"] .boot-skeleton__block');
    expect(indexHtml).toContain(':root[data-theme="light"] .boot-skeleton__row');
    expect(indexHtml).toContain(':root[data-theme="light"] .boot-skeleton__block');

    // 2) 浅色那套必须真的落成色值，不能只靠"没匹配到深色"的默认值
    expect(indexHtml).toContain(':root[data-theme="light"] .boot-skeleton__block { background: #e7e1de; }');
    expect(indexHtml).toContain(':root[data-theme="dark"] .boot-skeleton__block { background: #6b6156; }');

    // 3) 媒体查询只兜 data-theme 缺席：里面每条骨架规则都必须带 :root:not([data-theme])。
    //    裸 .boot-skeleton 选择器会连 data-theme="light" 一起染黑，正是要防的回退。
    const mediaBlocks = indexHtml.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?\n      \}/g) ?? [];
    const skeletonMediaBlocks = mediaBlocks.filter((block) => block.includes(".boot-skeleton__"));
    expect(skeletonMediaBlocks.length).toBe(1);
    for (const block of skeletonMediaBlocks) {
      expect(block).not.toMatch(/(^|\n)\s*\.boot-skeleton/);
    }
  });

  it("index.html 的内联 CSS 用的是同一组值（只改一边会红）", () => {
    // 块必须是实色：两个主题各一条 background 声明
    expect(indexHtml).toContain(`background: ${LIGHT_BLOCK};`);
    expect(indexHtml).toContain(`background: ${DARK_BLOCK};`);
    // 启动文字两套
    expect(indexHtml).toContain(`color: ${LIGHT_TEXT};`);
    expect(indexHtml).toContain(`color: ${DARK_TEXT};`);
    // 底色（与 00-tokens.css 的 --color-bg 浅/深两值相同）
    expect(indexHtml).toContain(`background: ${LIGHT_BG};`);
    expect(indexHtml).toContain(`background: ${DARK_BG};`);
  });
});
