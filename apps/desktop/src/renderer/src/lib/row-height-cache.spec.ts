import { describe, expect, it } from "vitest";
import { ROW_HEIGHT_CACHE_LIMIT, RowHeightCache } from "./row-height-cache.js";

/**
 * 行高测量表的上限行为。
 *
 * 这条缺口是"切换很多会话后 Map 只增不减"：单测钉住淘汰规则就够了，
 * 不需要起 Electron 去看内存曲线。
 */
describe("RowHeightCache", () => {
  it("超过上限时淘汰最久没写的那一行，长度恒定在上限", () => {
    const cache = new RowHeightCache(3);
    cache.set("a", 10);
    cache.set("b", 20);
    cache.set("c", 30);
    expect(cache.size).toBe(3);
    cache.set("d", 40);
    // a 是最早写的，被淘汰；b/c/d 留下
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(20);
    expect(cache.get("c")).toBe(30);
    expect(cache.get("d")).toBe(40);
    expect(cache.size).toBe(3);
  });

  it("重复写同一行不占两个位置，且刷新它的新鲜度", () => {
    const cache = new RowHeightCache(2);
    cache.set("a", 10);
    cache.set("b", 20);
    // 重写 a：它变成最新，b 变成最旧
    cache.set("a", 11);
    expect(cache.size).toBe(2);
    cache.set("c", 30);
    expect(cache.get("a")).toBe(11);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe(30);
  });

  it("读不提升新鲜度：只被读过、很久没写的行仍会按写入顺序淘汰", () => {
    const cache = new RowHeightCache(2);
    cache.set("a", 10);
    cache.set("b", 20);
    // 每帧 heights 数组都会 get 全部 id；若读会提升，a 就永远淘汰不掉
    expect(cache.get("a")).toBe(10);
    cache.set("c", 30);
    expect(cache.get("a")).toBeUndefined();
  });

  it("上限至少为 1：传 0 / 负数 / NaN 都不该变成「永远不淘汰」或「什么都不记」", () => {
    for (const bad of [0, -5, Number.NaN, 0.4]) {
      const cache = new RowHeightCache(bad);
      expect(cache.limit).toBe(1);
      cache.set("a", 1);
      cache.set("b", 2);
      expect(cache.size).toBe(1);
      expect(cache.get("b")).toBe(2);
    }
  });

  it("默认上限 2000 条：10k 行全部写一遍后只剩上限那么多", () => {
    const cache = new RowHeightCache(ROW_HEIGHT_CACHE_LIMIT);
    for (let i = 0; i < 10_000; i += 1) cache.set(`seed-${String(i)}`, 96 + (i % 7));
    expect(cache.size).toBe(ROW_HEIGHT_CACHE_LIMIT);
    // 留下的是最后写的 2000 条（8000..9999）；高度按 i % 7 变化，顺便验证留下的是**那几行**而不是别的
    expect(cache.get("seed-7999")).toBeUndefined();
    expect(cache.get("seed-8000")).toBe(96 + (8000 % 7));
    expect(cache.get("seed-9999")).toBe(96 + (9999 % 7));
  });
});
