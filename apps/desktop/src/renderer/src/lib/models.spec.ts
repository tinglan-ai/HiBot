import { describe, expect, it } from "vitest";
import { formatModelCacheAge, modelCatalogLabel, modelOptions } from "./models.js";

describe("模型清单文案", () => {
  it("相对时间按分钟/小时/天分级，未来时间不出现负数", () => {
    const now = 10_000_000;
    expect(formatModelCacheAge(now, now)).toBe("刚刚");
    expect(formatModelCacheAge(now - 59_999, now)).toBe("刚刚");
    expect(formatModelCacheAge(now - 60_000, now)).toBe("1 分钟前");
    expect(formatModelCacheAge(now - 59 * 60_000, now)).toBe("59 分钟前");
    expect(formatModelCacheAge(now - 60 * 60_000, now)).toBe("1 小时前");
    expect(formatModelCacheAge(now - 25 * 60 * 60_000, now)).toBe("1 天前");
    // 时钟回拨/文件被改成未来时间也不能显示"-3 分钟前"
    expect(formatModelCacheAge(now + 180_000, now)).toBe("刚刚");
  });

  it("缓存命中显示「缓存于」，刚拉的显示「刚刚获取」，都带个数", () => {
    const now = 10_000_000;
    expect(
      modelCatalogLabel(
        { models: ["m-a", "m-b"], fetchedAt: now - 3 * 60_000, fromCache: true, stale: false, embeddings: "unknown" },
        now,
      ),
    ).toBe("缓存于 3 分钟前 · 2 个模型");
    expect(
      modelCatalogLabel({ models: [], fetchedAt: now, fromCache: false, stale: false, embeddings: "unknown" }, now),
    ).toBe("刚刚获取 · 0 个模型");
  });

  it("网关没拉通时说的是「没拉通」，不说成缓存命中", () => {
    const now = 10_000_000;
    /*
     * 这一条守的是「两种旧清单别写成一样」：
     * fromCache 是省了请求（用户不用做任何事），stale 是请求失败（网关那侧有问题）。
     * 写成同一句话，用户就会以为过时清单是最新的。
     */
    expect(
      modelCatalogLabel(
        {
          models: ["m-a"],
          fetchedAt: now - 2 * 60 * 60_000,
          fromCache: true,
          stale: true,
          staleReason: "网关返回 HTTP 502",
          embeddings: "unknown",
        },
        now,
      ),
    ).toBe("没拉通网关，这是 2 小时前的清单 · 1 个模型");
  });
});

describe("模型候选值", () => {
  it("去空白、去重并保持网关顺序", () => {
    expect(modelOptions(["  m-b ", "m-a", "m-b", "", "   "])).toEqual(["m-b", "m-a"]);
    expect(modelOptions([])).toEqual([]);
  });
});
