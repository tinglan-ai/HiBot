import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UsageProviderGroup } from "@hibot/protocol";
import { UsageProviderTable } from "./usage-section.js";

/**
 * 「按网关」小表的渲染口径（M3：用户配了几个网关，要看出贵的那家花了多少）。
 *
 * 这个仓库没有 jsdom，组件测试就是静态渲染一遍再读 HTML——够验"金额怎么写、
 * 行序照谁的"这两条，而它俩正是用户真正会看错的地方。
 */
const group = (overrides: Partial<UsageProviderGroup> = {}): UsageProviderGroup => ({
  providerId: "p-1",
  providerName: "公司网关",
  model: "gpt-4o",
  promptTokens: 200_000,
  completionTokens: 100_000,
  totalTokens: 300_000,
  requests: 1,
  costUsd: 1.5,
  estimated: true,
  ...overrides,
});

describe("UsageProviderTable", () => {
  it("价不知道的那一行照样给金额，但打星号并当面解释一句", () => {
    const html = renderToStaticMarkup(
      createElement(UsageProviderTable, {
        rows: [group({ providerName: "自建网关", model: "my-own-model", costUsd: 2.5, estimated: false })],
      }),
    );

    /*
     * 以前这里写「≈ 未知」并把金额归零。归零会让"各组加起来"对不上页头的总计
     * （页头把未知价按默认中档估了进去），用户会以为有一笔账没记上。
     * 现在照给金额、只在数字后打星号表达不确定。
     */
    expect(html).toContain("≈ $2.50*");
    // 星号必须解释，否则用户不知道它算不算数
    expect(html).toContain("不在内置价格表里");
  });

  it("已知单价的行写「≈ 金额」，行序原样照宿主给的（界面不再排一次）", () => {
    const html = renderToStaticMarkup(
      createElement(UsageProviderTable, {
        rows: [
          // 宿主已按金额从多到少排好：贵的在前
          group({ providerId: "p-expensive", providerName: "贵网关", costUsd: 1.5 }),
          group({ providerId: "p-cheap", providerName: "便宜网关", costUsd: 0.09 }),
        ],
      }),
    );

    expect(html).toContain("≈ $1.50");
    expect(html).toContain("≈ $0.09");
    expect(html.indexOf("贵网关")).toBeLessThan(html.indexOf("便宜网关"));
    // 两行都算得出来时不该出现那句未知说明
    expect(html).not.toContain("不在内置价格表里");
  });
});
