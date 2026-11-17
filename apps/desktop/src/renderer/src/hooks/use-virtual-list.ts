import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { computeWindow, DEFAULT_ROW_HEIGHT, type WindowRange } from "../lib/virtual-window.js";
import { ROW_HEIGHT_CACHE_LIMIT, RowHeightCache } from "../lib/row-height-cache.js";

/**
 * 消息列表虚拟滚动的胶水层。
 *
 * 纯算术在 `lib/virtual-window.ts`，这里负责其余四件事：
 * 1) 用 ResizeObserver 采集每行真实高度，**按消息 id 记忆**（消息 id 全局唯一，切会话不必清表）；
 * 2) 把滚动位置、视口高度、行高变化折成"该渲染哪一段"；
 * 3) 行高从估算值变成真实值时**保住视线**（不然往上翻历史会一跳一跳）；
 * 4) 给 App 提供"按锚点滚动"的能力，供加载更早、切回会话使用。
 *
 * 一条硬约定：**App 每次程序化改 scrollTop 都必须走这里的方法**。窗口是按滚动位置算出来的，
 * 绕过它直接写 `el.scrollTop`，窗口要等下一次 scroll 事件才挪，中间那一帧画出来的是旧窗口
 * 加大片 padding——用户看到的是底部一块空白。
 */

/**
 * 行间距。**恒为 0**——间距已经算进每一行自己的盒子里（`.msg` 的 padding-top）。
 *
 * 不变量（改这个文件之前先认这条）：
 *   任意两行之间的视觉间距 = 上一行 padding-bottom + 下一行 padding-top，
 *   而"一行的推进量" = ResizeObserver 量到的 borderBox 高度。padding 在 borderBox 内，
 *   所以推进量天然包含间距，模型里**不需要再额外加任何常量**。
 *
 * 上一轮正是卡在这里：间距写成 `高度 + THREAD_GAP`，于是它只能是一个对所有行都相同的
 * 定值。想按"同一个人连发就紧排、换人就松排"改 CSS margin，就会和这个常量对不上：
 * ResizeObserver 的 borderBoxSize **不含 margin**，每行差 12px，2000 条就是 24 000px 的
 * 累积误差——贴底与锚点补偿全按行数漂，滚到一半就找不回原来的位置。
 * 换成 padding 之后间距有了资格随行变化，而锚点数学（前缀和 = 行高之和）一个字不用改。
 *
 * 为什么也不回到 `.thread` 的 flex gap：gap 只出现在相邻元素之间，而虚拟滚动要在上下各塞
 * 一个占位 li——多两个元素就多两个 gap，窗口大小一变（滚一行）总高就跳一下，滚动条跟着抖。
 */
export const THREAD_GAP = 0;

/** 一行在视口里的位置：用消息 id + 它到视口顶的距离描述，与总高无关 */
export interface VirtualAnchor {
  id: string;
  /** 这一行顶边到视口顶的距离；向上翻时可能是负数（行只露出一半） */
  offset: number;
}

export interface UseVirtualListOptions {
  /** 消息 id 顺序；窗口按它取下标 */
  ids: readonly string[];
  /** 滚动容器（App 的 .chat）。传进来而不是自己建：App 的滚动跟随要用同一个 */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** 视口上下各多渲染几行；太小滚动时能看到空白，太大等于没虚拟化 */
  overscan?: number;
  /** 从未测量过的行先用这个高度估 */
  estimate?: number;
  /**
   * 额外的行间隔。默认 THREAD_GAP = 0，因为间距已经量在行盒子里（见 THREAD_GAP 的说明）；
   * 留着这个口子是为了让"模型里的额外间隔"显式可见，而不是藏回某个常量里。
   */
  gap?: number;
  /** 是否贴着底：测量改变总高后要重新贴住，否则最后一行会被顶出视口 */
  stickToBottomRef?: RefObject<boolean>;
  /**
   * 测量表最多记多少行，默认 ROW_HEIGHT_CACHE_LIMIT。
   *
   * 表按消息 id 记忆、切会话不清（id 全局唯一，切回来不必重量），
   * 所以必须有上限，否则切几十个长会话后它只增不减。见 lib/row-height-cache.ts。
   */
  cacheLimit?: number;
}

export interface VirtualList {
  /** 当前该渲染的区间（已含 overscan） */
  range: WindowRange;
  /** 挂到列表 ul 上：窗口坐标以它的内容顶部为原点 */
  listRef: RefObject<HTMLUListElement | null>;
  /** 滚到某个偏移（相对滚动容器）并同步窗口 */
  scrollTo: (offset: number) => void;
  /** 滚到底并同步窗口 */
  scrollToEnd: () => void;
  /** 记下"现在视口顶端是哪条消息、偏了多少"；列表为空时返回 null */
  captureAnchor: () => VirtualAnchor | null;
  /** 把某条消息放回视口顶端的同一位置。锚点不在当前列表里时返回 false */
  scrollToAnchor: (anchor: VirtualAnchor) => boolean;
}

const EMPTY_RANGE: WindowRange = { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };

/** 锚点校正最多重试几轮：每轮都会让更多行拿到真实高度，两三轮就收敛，给个上界防死循环 */
const ANCHOR_MAX_PASSES = 6;

export function useVirtualList(options: UseVirtualListOptions): VirtualList {
  const {
    ids,
    scrollRef,
    overscan = 6,
    estimate = DEFAULT_ROW_HEIGHT,
    stickToBottomRef,
    cacheLimit = ROW_HEIGHT_CACHE_LIMIT,
  } = options;
  const gap = options.gap ?? THREAD_GAP;

  const listRef = useRef<HTMLUListElement | null>(null);
  /** 列表内容顶相对滚动内容顶的偏移（上面还有「加载更早」按钮/错误条） */
  const listOffsetRef = useRef(0);
  /** 列表内的滚动位置（scrollTop 减掉上面那块）；测量补偿要同步读，不能只靠 state */
  const scrollTopRef = useRef(0);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  /** 测量表变了就 +1，逼高度数组与窗口重算 */
  const [version, setVersion] = useState(0);
  /**
   * 行高测量表。用 LRU 而不是裸 Map：它按 id 记忆、切会话不清，
   * 没有上限时切换很多长会话后只增不减（见 lib/row-height-cache.ts 的说明）。
   * 只建一次：换实例等于丢掉所有已测高度。
   */
  const heightsRef = useRef<RowHeightCache>(new RowHeightCache(cacheLimit));
  const idsRef = useRef<readonly string[]>(ids);
  const observedRef = useRef<Map<Element, string>>(new Map());
  const observerRef = useRef<ResizeObserver | null>(null);
  /** 正在逼近的锚点；每次提交后按 DOM 实测位置纠一次，见 scrollToAnchor */
  const pendingAnchorRef = useRef<{ anchor: VirtualAnchor; passes: number } | null>(null);
  /**
   * 最近一次程序化写入的 scrollTop。
   *
   * 用来区分"这个 scroll 事件是我们自己造成的"还是用户真的动了手：
   * 锚点纠偏要跨几帧反复微调，用户在这期间往上一滚，纠偏必须立刻让位，
   * 否则他会被一股看不见的力拽回去（实测：点完「加载更早」马上滚到顶，画面又自己弹回去）。
   * 只比数值不比标志位：标志位在没有真正产生 scroll 事件时会残留，反而把用户的第一次滚动误判成自己的。
   */
  const selfScrollTopRef = useRef<number | null>(null);
  /**
   * "要贴到底"的意图还没落实。
   *
   * scrollToEnd 同步写的那次 scrollTop 会被浏览器按旧窗口的总高夹住（见那里的说明），
   * 所以置上这个标志，在窗口真的挪到末尾之后的那次提交里再贴一次。
   *
   * 它是**粘住**的，不是"贴一次就清"：末尾那几行的真实高度是分批测出来的，
   * 每测出一批总高就长一点，贴一次会在底部留下几十像素空白（实测 118px 且不再收敛）。
   * 只有两种情况清掉：用户自己滚了（他要停在原处，不是被拽到底）、
   * 或者调用方显式滚到了某个位置（scrollTo，比如切会话恢复位置）。
   */
  const pendingEndRef = useRef(false);

  idsRef.current = ids;
  const indexById = useMemo(() => {
    const map = new Map<string, number>();
    ids.forEach((id, index) => {
      // 重复 id 只认第一次：窗口下标必须与渲染的 key 一一对应
      if (!map.has(id)) map.set(id, index);
    });
    return map;
  }, [ids]);

  /** 每项占的推进量：未测量的用估算值，已测量的就是 borderBox（padding 已含在其中） */
  const heights = useMemo(
    () => ids.map((id) => (heightsRef.current.get(id) ?? estimate) + gap),
    // version 是测量表的变更计数：只有它会让 heightsRef 的内容变化
    [ids, estimate, gap, version],
  );
  /** 最新一份高度数组：锚点换算要用它，而它只在渲染期存在（放 ref 才不会把回调拖成每帧重建） */
  const latestHeightsRef = useRef<readonly number[]>(heights);
  latestHeightsRef.current = heights;

  /** 前 index 项的累计高度（含间距） */
  const positionOf = useCallback((index: number): number => {
    const list = latestHeightsRef.current;
    let sum = 0;
    for (let i = 0; i < index && i < list.length; i += 1) sum += list[i] ?? 0;
    return sum;
  }, []);

  /** 列表内容顶在滚动内容里的偏移；上面那块变化时它跟着变 */
  const measureListOffset = useCallback((): number => {
    const el = scrollRef.current;
    const list = listRef.current;
    if (el === null || list === null) return 0;
    // 两者都在同一个滚动内容里，视口坐标的差 + 当前 scrollTop 就是内容坐标里的偏移
    return list.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  }, [scrollRef]);

  /** 把滚动容器里的真实位置同步进 state；返回列表内坐标 */
  const syncScroll = useCallback((): number => {
    const el = scrollRef.current;
    if (el === null) return 0;
    listOffsetRef.current = measureListOffset();
    const next = el.scrollTop - listOffsetRef.current;
    scrollTopRef.current = next;
    setListScrollTop(next);
    return next;
  }, [measureListOffset, scrollRef]);

  const scrollTo = useCallback(
    (offset: number) => {
      const el = scrollRef.current;
      if (el === null) return;
      el.scrollTop = offset;
      // 记下夹过之后的值（浏览器会按内容高度夹一次），它才是"自己造成的那次滚动"
      selfScrollTopRef.current = el.scrollTop;
      // 显式滚到某处 = 放弃贴底意图，否则下一次提交会把这次定位顶掉
      pendingEndRef.current = false;
      syncScroll();
    },
    [scrollRef, syncScroll],
  );

  const scrollToEnd = useCallback(() => {
    const el = scrollRef.current;
    if (el === null) return;
    /**
     * 先把窗口挪到末尾再贴底。
     *
     * 同步 setState 会在同一次布局里重算出末尾那段窗口，这一帧画出来的就是最后几行；
     * 反过来的话浏览器先按"旧窗口 + 大 padding"画一帧，用户看到底部一片空白。
     */
    scrollTopRef.current = Number.POSITIVE_INFINITY;
    setListScrollTop(Number.POSITIVE_INFINITY);
    el.scrollTop = el.scrollHeight;
    selfScrollTopRef.current = el.scrollTop;
    /**
     * 上面那一行**贴不准**，还要在提交后补一次，见 pendingEndRef。
     *
     * 写 scrollTop = scrollHeight 是同步的，浏览器立刻按**当前**（旧窗口的）scrollHeight
     * 夹一次；而窗口要到下一次提交才挪到末尾，那时总高变小了，于是停在"旧最大滚动位置"，
     * 距底还差一截。实测从列表顶部按 Ctrl+End 会留 280px，而且再也不会自己收敛——
     * 用户看到的是"已经到底了，但底下还有一片空白"。补的那一次在窗口挪到末尾之后执行，
     * 那时 scrollHeight 才是最终值。
     */
    pendingEndRef.current = true;
    syncScroll();
  }, [scrollRef, syncScroll]);

  const captureAnchor = useCallback((): VirtualAnchor | null => {
    const el = scrollRef.current;
    const list = listRef.current;
    if (el === null || list === null) return null;
    const viewportTop = el.getBoundingClientRect().top;
    // 取"第一个底边还在视口顶之下"的行：它才是用户视线所在的那一条
    for (const node of list.querySelectorAll<HTMLElement>("[data-vrow-id]")) {
      const id = node.dataset["vrowId"];
      if (id === undefined) continue;
      const rect = node.getBoundingClientRect();
      if (rect.bottom > viewportTop + 0.5) return { id, offset: rect.top - viewportTop };
    }
    return null;
  }, [scrollRef]);

  /**
   * 把锚点放回原位。
   *
   * 不能只按模型算一次：窗口里那些"刚渲染还没测过"的行在模型里是估算值，在 DOM 里是真实值，
   * 两者差出来的量会直接体现为锚点偏几行（加载更早时最多见过偏 19 行）。
   * 所以这里先按模型摆到位，再在每次提交后用 DOM 实测位置纠一次，几轮就收敛——
   * 每一轮都有更多行拿到真实高度，误差单调缩小。
   */
  const scrollToAnchor = useCallback(
    (anchor: VirtualAnchor): boolean => {
      const index = indexById.get(anchor.id);
      if (index === undefined) return false;
      pendingAnchorRef.current = { anchor, passes: 0 };
      scrollTo(measureListOffset() + positionOf(index) + anchor.offset);
      return true;
    },
    [indexById, measureListOffset, positionOf, scrollTo],
  );

  /**
   * 采到一批真实行高。
   *
   * 关键在保住视线：行高从估算值变成真实值时，**滚动位置以上的内容总高会变**，
   * 不补偿视口里的内容就整体窜一下。做法是记住"变更前视口顶端那一行 + 它到视口顶的距离"，
   * 应用新高度后把同一行放回同一位置——与总高、与哪几行变了都无关。
   */
  const applyHeights = useCallback(
    (updates: Map<string, number>) => {
      const map = heightsRef.current;
      const list = idsRef.current;
      const total = list.length;

      // 只记"变化超过 1px"的行：流式输出每个 token 都在长高，每次都记等于每帧重排
      const changed = new Map<string, number>();
      for (const [id, height] of updates) {
        if (!(height > 0)) continue;
        if (!indexById.has(id)) continue;
        const prev = map.get(id) ?? estimate;
        if (Math.abs(prev - height) <= 1) continue;
        changed.set(id, height);
      }
      if (changed.size === 0) return;

      const el = scrollRef.current;
      const top = Math.min(scrollTopRef.current, Number.POSITIVE_INFINITY);
      let anchorIndex = 0;
      let anchorOffset = 0;
      if (el !== null && Number.isFinite(top)) {
        // 变更前：找到视口顶端那一行，记下它顶边到滚动位置的距离
        let cumulative = 0;
        anchorIndex = total;
        for (let i = 0; i < total; i += 1) {
          const id = list[i];
          if (id === undefined) break;
          const height = (map.get(id) ?? estimate) + gap;
          if (cumulative + height > top) {
            anchorIndex = i;
            anchorOffset = top - cumulative;
            break;
          }
          cumulative += height;
        }
      }

      for (const [id, height] of changed) map.set(id, height);

      if (el !== null && Number.isFinite(top) && anchorIndex < total) {
        const id = list[anchorIndex];
        const next = id === undefined ? top : positionOf(anchorIndex) + anchorOffset;
        if (Math.abs(next - top) >= 1) {
          el.scrollTop = listOffsetRef.current + next;
          scrollTopRef.current = el.scrollTop - listOffsetRef.current;
          setListScrollTop(scrollTopRef.current);
        }
      }
      setVersion((v) => v + 1);
    },
    [estimate, gap, indexById, positionOf, scrollRef],
  );

  const range = useMemo(
    () =>
      computeWindow({
        total: ids.length,
        heights,
        scrollTop: listScrollTop,
        viewportHeight,
        overscan,
      }),
    [ids.length, heights, listScrollTop, viewportHeight, overscan],
  );

  // 行高采集：一个 ResizeObserver 管所有已渲染行，靠 data-vrow-id 反查消息 id。
  // 回调走 ref 取最新实现，观察器本身只建一次——每次渲染重建会丢掉已观察的目标
  const applyHeightsRef = useRef(applyHeights);
  applyHeightsRef.current = applyHeights;
  useEffect(() => {
    const observed = observedRef.current;
    const observer = new ResizeObserver((entries) => {
      const updates = new Map<string, number>();
      for (const entry of entries) {
        const id = observed.get(entry.target);
        if (id === undefined) continue;
        /**
         * 取 borderBox 而不是 contentBox：行间距做在 padding 里，只有 borderBox 才把它带上。
         * （也不能靠 margin：borderBoxSize 不含 margin，那样间距就只能是一个恒定常量。）
         */
        const box = entry.borderBoxSize[0];
        const height = box === undefined ? entry.target.getBoundingClientRect().height : box.blockSize;
        if (height > 0) updates.set(id, height);
      }
      if (updates.size > 0) applyHeightsRef.current(updates);
    });
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
      observed.clear();
    };
  }, []);

  /**
   * 每次提交后做三件事：观察目标对账、视口高度跟上、锚点纠偏。
   *
   * 都放在 layout effect 而不是 effect 里：首帧 viewportHeight 还是 0，窗口会算出空区间，
   * 在 effect 里补就是"先画一帧空白、再画消息"。布局阶段补齐，用户看不到这一帧。
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const list = listRef.current;
    const observer = observerRef.current;

    // 1) 新挂上的行开始观察，卸掉的停止观察。不按 range 变化触发：同一个区间里 id 也可能
    //    整批换掉（前插后下标平移），每次提交对一遍最省心，代价是 querySelectorAll 几十个节点
    if (observer !== null && list !== null) {
      const observed = observedRef.current;
      const current = new Set<Element>();
      for (const node of list.querySelectorAll<HTMLElement>("[data-vrow-id]")) {
        const id = node.dataset["vrowId"];
        if (id === undefined) continue;
        current.add(node);
        if (!observed.has(node)) {
          observed.set(node, id);
          observer.observe(node);
        }
      }
      for (const node of observed.keys()) {
        if (current.has(node)) continue;
        observer.unobserve(node);
        observed.delete(node);
      }
    }

    if (el === null || list === null) return;

    // 2) 视口高度与列表偏移：上面那块（「加载更早」/错误条）出现或消失都会顶动列表
    const height = el.clientHeight;
    setViewportHeight((prev) => (prev === height ? prev : height));
    const offset = measureListOffset();
    if (Math.abs(offset - listOffsetRef.current) >= 1) {
      listOffsetRef.current = offset;
      const next = el.scrollTop - offset;
      scrollTopRef.current = next;
      setListScrollTop(next);
    }

    /**
     * 2.5) 落实"贴到底"的意图。
     *
     * 必须放在这里而不是 scrollToEnd 里：窗口是在**这次提交**才挪到末尾的，
     * 只有现在的 scrollHeight 才是最终值。用 scrollTop = scrollHeight 而不是
     * scrollTop += gap——浏览器自己会夹到最大滚动位置，多算一次反而可能因为
     * 又一次测量变化而差几像素。
     */
    if (pendingEndRef.current) {
      el.scrollTop = el.scrollHeight;
      selfScrollTopRef.current = el.scrollTop;
      scrollTopRef.current = el.scrollTop - listOffsetRef.current;
      setListScrollTop(scrollTopRef.current);
    }

    // 3) 锚点纠偏：按 DOM 实测位置把目标行放回它该在的地方
    const pending = pendingAnchorRef.current;
    if (pending === null) return;
    pending.passes += 1;
    const target = list.querySelector<HTMLElement>(`[data-vrow-id="${pending.anchor.id}"]`);
    if (target === null || pending.passes > ANCHOR_MAX_PASSES) {
      pendingAnchorRef.current = null;
      return;
    }
    const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top - pending.anchor.offset;
    if (Math.abs(delta) < 1) {
      pendingAnchorRef.current = null;
      return;
    }
    el.scrollTop += delta;
    selfScrollTopRef.current = el.scrollTop;
    syncScroll();
  });

  // 滚动：窗口跟着滚动位置走。不包 rAF——浏览器本身按帧合并 scroll 事件，
  // 多包一层只会让窗口晚一帧，贴底时看得到空白
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const onScroll = (): void => {
      const own = selfScrollTopRef.current;
      if (own !== null && Math.abs(el.scrollTop - own) < 1) {
        // 自己写进去的那一次，不算用户滚动
        selfScrollTopRef.current = null;
      } else {
        // 用户真的动了：正在逼近的锚点立刻作废，别把人拽回去；待贴底的意图也一起作废
        selfScrollTopRef.current = null;
        pendingAnchorRef.current = null;
        pendingEndRef.current = false;
      }
      syncScroll();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    syncScroll();
    return () => el.removeEventListener("scroll", onScroll);
  }, [scrollRef, syncScroll]);

  // 视口高度变化（窗口缩放、面板开合）要重算
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const observer = new ResizeObserver(() => {
      setViewportHeight(el.clientHeight);
      syncScroll();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, syncScroll]);

  // 贴底：测量让总高变化后重新贴住底部，否则最后一行会被顶出视口
  useEffect(() => {
    if (stickToBottomRef === undefined || !stickToBottomRef.current) return;
    scrollToEnd();
  }, [version, stickToBottomRef, scrollToEnd]);

  return {
    range: ids.length === 0 ? EMPTY_RANGE : range,
    listRef,
    scrollTo,
    scrollToEnd,
    captureAnchor,
    scrollToAnchor,
  };
}
