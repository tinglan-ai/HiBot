import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../../../lib/contrast.js";
import type { HibotClient } from "../../../lib/client.js";
import { PermissionSection } from "./permission-section.js";

/**
 * 权限区的两件事：颜色读不读得出来、默认态有没有多出一条空行。
 *
 * 颜色断的是 00-tokens.css 里的最终值，不是"看起来还行"：
 * 正文（12–13px）的门槛是 4.5:1，低于这个数在弱视/劣质屏上等于没写。
 * 测试没有 DOM，对比度是纯函数，直接调；结构用 renderToStaticMarkup 出一遍。
 */
describe("权限区颜色对比度（WCAG 2.x 正文门槛 4.5:1）", () => {
  it("灰底注释「这是宿主的硬上限」亮/暗都过线", () => {
    // 00-tokens.css：浅色 text-secondary = n-700 #706762，raised = n-200 #f2eeeb
    expect(contrastRatio("#706762", "#f2eeeb")).toBeGreaterThanOrEqual(4.5);
    // 暗色：text-secondary = n-300 #e7e1de，raised = #2a2320
    expect(contrastRatio("#e7e1de", "#2a2320")).toBeGreaterThanOrEqual(4.5);
  });

  it("「完全」档的红字警示亮/暗都过线", () => {
    // 00-tokens.css：bad-fg / bad-bg；浅色 #b02a2a on #fdeaea
    expect(contrastRatio("#b02a2a", "#fdeaea")).toBeGreaterThanOrEqual(4.5);
    // 暗色 #ff8b8b on #341919
    expect(contrastRatio("#ff8b8b", "#341919")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("权限区默认态结构", () => {
  it("来源行下面没有空的占位元素（没消息就不渲染状态行）", () => {
    /*
     * 这条守的是截图里那个"像少了一行"的空白：状态行以前常驻，空着也占
     * min-height: 20px + margin-top: 8px。现在只有真的有话说才渲染。
     *
     * 用假 client 只是为了过类型：renderToStaticMarkup 不跑 useEffect，
     * 组件停在"还没拉到"的默认态，正好就是这里要验的初始结构。
     */
    const client = {
      getPermissionSettings: async () => ({ global: "workspace", source: "default" }),
    } as unknown as HibotClient;

    const html = renderToStaticMarkup(createElement(PermissionSection, { client }));

    // 来源行本身必须在：不能为了消空白把它一起删了
    expect(html).toContain('data-testid="settings-permission-source"');
    // 状态行只在有消息时出现：默认态既没有空壳，也不该有 testid
    expect(html).not.toContain("settings-permission-status");
    // 兜底：整个默认态里不能有任何空的块级壳（<p class="..."></p> / <div ...></div>）
    expect(html).not.toMatch(/<(p|div)[^>]*><\/\1>/);
    // 解释块还在，并且走的是统一后的 .note
    expect(html).toContain('class="note" data-testid="settings-permission-note"');
  });
});