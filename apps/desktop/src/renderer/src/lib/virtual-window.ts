/**
 * 消息列表的虚拟窗口计算。
 *
 * 纯函数、不碰 DOM：给定"总条数 + 每行高度 + 滚动位置 + 视口高度"，算出该渲染哪一段，
 * 以及上下要留多少 padding 才能让滚动条高度与真实内容一致。抽出来的原因是它全是
 * 边界算术（空列表、超长单行、滚到顶/底、overscan=0），单测能直接把每条边界钉死，
 * 而不用起一个 Electron 去看像素。
 */

/**
 * 未测量过的行先用这个值估：与设计稿里"一行正文 + 一行署名"的量级相当。
 *
 * 这个数要跟着行盒一起改：间距从"行外 margin"搬进"行内 padding"之后，
 * 每行盒子高了 20px（见 styles/30-chat.css 的 .msg），估值不跟着加就会让
 * 没测过的行按 96 累加——滚动条长度与"跳到末尾"的位置都会偏，偏多少取决于跳过了多少行。
 */
export const DEFAULT_ROW_HEIGHT = 116;

export interface WindowInput {
  /** 列表总条数 */
  total: number;
  /**
   * 每项高度（**含行间距**），长度应为 total；短了的按 0 算。
   * 未测量过的项由调用方填估算值。
   */
  heights: readonly number[];
  /** 滚动位置，**相对消息列顶部**（不是滚动容器的 scrollTop，上面还有「加载更早」按钮） */
  scrollTop: number;
  /** 滚动容器可视高度 */
  viewportHeight: number;
  /** 视口上下各多渲染几行：滚动时不容易看到空白 */
  overscan: number;
}

export interface WindowRange {
  /** 首个要渲染的下标（含） */
  start: number;
  /** 最后一个要渲染的下标（不含） */
  end: number;
  /** 窗口上方被省略内容的总高度 */
  paddingTop: number;
  /** 窗口下方被省略内容的总高度 */
  paddingBottom: number;
}

/** 前缀和：prefix[i] = heights[0..i) 之和，长度 total + 1 */
export function prefixHeights(heights: readonly number[], total: number): number[] {
  const prefix = Array.from<number>({ length: total + 1 }).fill(0);
  prefix[0] = 0;
  let sum = 0;
  for (let i = 0; i < total; i += 1) {
    const h = heights[i] ?? 0;
    // 负高度没有物理意义，会破坏前缀和的单调性（二分就失效了），一律当 0
    sum += h > 0 ? h : 0;
    prefix[i + 1] = sum;
  }
  return prefix;
}

/** 第一个 prefix[i] > value 的下标（prefix 单调不减）；可能返回 prefix.length */
function upperBound(prefix: readonly number[], value: number): number {
  let lo = 0;
  let hi = prefix.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((prefix[mid] ?? 0) > value) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** 第一个 prefix[i] >= value 的下标；可能返回 prefix.length */
function lowerBound(prefix: readonly number[], value: number): number {
  let lo = 0;
  let hi = prefix.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((prefix[mid] ?? 0) >= value) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * 算出一个窗口。
 *
 * 定位用前缀和二分：10k 条时每帧线性扫一遍是 10k 次加法，二分是 14 次比较。
 * 返回的 padding 让"窗口内已渲染内容 + 上下 padding"恒等于全部内容的高度，
 * 所以滚动条长度、贴底位置都不会因为虚拟化而跳动。
 */
export function computeWindow(input: WindowInput): WindowRange {
  const total = Math.max(0, Math.floor(input.total));
  if (total === 0) return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };

  const prefix = prefixHeights(input.heights, total);
  const contentHeight = prefix[total] ?? 0;
  const overscan = Math.max(0, Math.floor(input.overscan));
  const viewport = Math.max(0, input.viewportHeight);
  // 越界夹回：滚动回弹、内容刚变短（切会话/删消息）时 scrollTop 会超过最大滚动位置，
  // 不夹的话窗口会算到列表外面，渲染出一段空白
  const top = Math.min(Math.max(0, input.scrollTop), contentHeight);
  const bottom = top + viewport;

  // 第一个可见项 = 最后一个顶边 <= top 的项
  const firstVisible = Math.min(Math.max(upperBound(prefix, top) - 1, 0), total - 1);
  // 可见区右端（不含）= 第一个底边 >= bottom 的项
  const visibleEnd = Math.min(Math.max(lowerBound(prefix, bottom), firstVisible + 1), total);

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, Math.max(visibleEnd + overscan, start + 1));

  return {
    start,
    end,
    paddingTop: prefix[start] ?? 0,
    paddingBottom: contentHeight - (prefix[end] ?? contentHeight),
  };
}
