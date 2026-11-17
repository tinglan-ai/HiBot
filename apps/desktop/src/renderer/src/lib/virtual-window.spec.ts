import { describe, expect, test } from "vitest";
import { computeWindow, DEFAULT_ROW_HEIGHT, prefixHeights } from "./virtual-window.js";

/**
 * 虚拟窗口的边界算术。
 *
 * 这些用例的价值在于：窗口算错的表现是"滚动条跳动 / 视口露出空白 / 加载更早后视线跳走"，
 * 全都是像素级现象，靠 E2E 断言很难定位到是 start 差了 1 还是 paddingBottom 少了 20。
 * 把边界钉在这里，E2E 只负责验证"真的接到了界面上"。
 */

const H = 100;

function windowOf(overrides: Partial<Parameters<typeof computeWindow>[0]> = {}) {
  return computeWindow({
    total: 10,
    heights: Array.from<number>({ length: 10 }).fill(H),
    scrollTop: 0,
    viewportHeight: 300,
    overscan: 0,
    ...overrides,
  });
}

describe("computeWindow", () => {
  test("空列表：区间为空、上下 padding 都是 0", () => {
    expect(computeWindow({ total: 0, heights: [], scrollTop: 0, viewportHeight: 300, overscan: 6 })).toEqual({
      start: 0,
      end: 0,
      paddingTop: 0,
      paddingBottom: 0,
    });
  });

  test("总数小于窗口：全部渲染，padding 为 0", () => {
    const range = windowOf({ total: 2, heights: [H, H], viewportHeight: 800 });
    expect(range).toEqual({ start: 0, end: 2, paddingTop: 0, paddingBottom: 0 });
  });

  test("滚到顶：从 0 开始，paddingTop 为 0", () => {
    const range = windowOf({ scrollTop: 0, overscan: 0 });
    expect(range.start).toBe(0);
    expect(range.paddingTop).toBe(0);
    // 视口 300 / 行高 100 = 3 行；第 3 行（下标 3）的顶边刚好等于 300，不在视口内
    expect(range.end).toBe(3);
    expect(range.paddingBottom).toBe(7 * H);
  });

  test("滚到底：最后一个下标一定在窗口里，paddingBottom 为 0", () => {
    // 内容总高 1000，视口 300 → 最大 scrollTop 700
    const range = windowOf({ scrollTop: 700 });
    expect(range.end).toBe(10);
    expect(range.paddingBottom).toBe(0);
    expect(range.start).toBe(7);
    expect(range.paddingTop).toBe(7 * H);
  });

  test("scrollTop 超出内容高度（回弹/内容刚变短）时夹回底部，不越界", () => {
    const range = windowOf({ scrollTop: 99_999 });
    expect(range.end).toBe(10);
    expect(range.paddingBottom).toBe(0);
    expect(range.start).toBeLessThan(10);
  });

  test("负 scrollTop 当 0 处理（macOS 回弹）", () => {
    expect(windowOf({ scrollTop: -120 }).start).toBe(0);
  });

  test("超长单条：它独占视口时窗口不会把后面的行漏掉", () => {
    // 第 3 条高 5000：从它的中间开始看，窗口应只包含它
    const heights = [H, H, H, 5000, H, H, H, H, H, H];
    const range = windowOf({ heights, scrollTop: 1000, viewportHeight: 300 });
    expect(range.start).toBe(3);
    // 视口 300 完全落在第 3 条里（它占 300..5300），所以 end 只到 4
    expect(range.end).toBe(4);
    expect(range.paddingTop).toBe(3 * H);
    expect(range.paddingBottom).toBe(6 * H);
  });

  test("超长单条正好结束在视口顶端：它不应再被算进窗口", () => {
    const heights = [5000, H, H, H, H, H, H, H, H, H];
    const range = windowOf({ heights, scrollTop: 5000, viewportHeight: 300 });
    expect(range.start).toBe(1);
    expect(range.end).toBe(4);
  });

  test("overscan=0 时窗口就是可见区，不多渲染", () => {
    const range = windowOf({ scrollTop: 0, overscan: 0 });
    expect(range.start).toBe(0);
    expect(range.end).toBe(3);
  });

  test("overscan 只扩窗口，不改 padding 的合计", () => {
    const plain = windowOf({ scrollTop: 300, overscan: 0 });
    const wide = windowOf({ scrollTop: 300, overscan: 2 });
    expect(wide.start).toBe(plain.start - 2);
    expect(wide.end).toBe(plain.end + 2);
    // 上下 padding 加上窗口内容仍然等于总高：滚动条长度不会因为 overscan 变
    const total = 10 * H;
    expect(wide.paddingTop + (wide.end - wide.start) * H + wide.paddingBottom).toBe(total);
  });

  test("overscan 在两端被夹住，不会算出负下标或超过总数", () => {
    const top = windowOf({ scrollTop: 0, overscan: 10 });
    expect(top.start).toBe(0);
    const bottom = windowOf({ scrollTop: 700, overscan: 10 });
    expect(bottom.end).toBe(10);
  });

  test("padding 恒等于窗口外的高度和，任何滚动位置都成立", () => {
    const heights = [40, 120, 96, 300, 60, 88, 150, 72];
    const total = heights.reduce((a, b) => a + b, 0);
    for (let scrollTop = 0; scrollTop <= total; scrollTop += 37) {
      const range = computeWindow({ total: heights.length, heights, scrollTop, viewportHeight: 200, overscan: 1 });
      const inside = heights.slice(range.start, range.end).reduce((a, b) => a + b, 0);
      expect(range.paddingTop + inside + range.paddingBottom).toBe(total);
      // 窗口必须非空，且每个可见行都在窗口里
      expect(range.end).toBeGreaterThan(range.start);
    }
  });

  test("heights 比 total 短时缺失项按 0 算，不崩", () => {
    const range = computeWindow({ total: 5, heights: [H, H], scrollTop: 0, viewportHeight: 300, overscan: 0 });
    expect(range.start).toBe(0);
    expect(range.end).toBeGreaterThanOrEqual(1);
  });

  test("heights 里的负数/NaN 不破坏前缀和的单调性", () => {
    const prefix = prefixHeights([100, -50, Number.NaN, 80], 4);
    expect(prefix).toEqual([0, 100, 100, 100, 180]);
  });

  test("total 为小数/负数时向下取整并夹到 0", () => {
    expect(computeWindow({ total: -3, heights: [], scrollTop: 0, viewportHeight: 100, overscan: 0 }).end).toBe(0);
    expect(
      computeWindow({ total: 2.9, heights: [H, H], scrollTop: 0, viewportHeight: 1000, overscan: 0 }).end,
    ).toBe(2);
  });

  test("默认估算高度与 CSS 的 contain-intrinsic-size 对齐（防止两边漂移）", () => {
    // 行盒里含 20px 行间距（间距从 margin 搬进 padding 之后），估值跟着走
    expect(DEFAULT_ROW_HEIGHT).toBe(116);
  });
});
