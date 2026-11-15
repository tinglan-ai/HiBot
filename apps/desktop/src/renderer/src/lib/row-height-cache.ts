/**
 * 行高测量表的 LRU。
 *
 * 为什么需要上限：测量表按消息 id 记忆真实行高，而 id 全局唯一、切会话**不清表**
 * （这正是它的价值——切回旧会话时行高已知，不用重新量一遍再跳一下）。代价是
 * 用户切换几十个长会话后，表里会攒下每个会话的每一行：10k 条 × 几十个会话
 * 就是几十万个 number，且永远不释放。它不会立刻致命，但是一条只增不减的内存。
 *
 * 上限取 2000：一个会话一屏十几行、用户来回翻几十次也就触及几百行，
 * 2000 足够覆盖"当前会话 + 最近翻过的几段历史"，超出部分淘汰的是更早的会话。
 * 被淘汰的行下次进视口会重新测量一次（ResizeObserver 本来就在观察），
 * 代价是那一行用估算值画一帧，不影响正确性。
 *
 * 为什么不写成"每次 get 都提升"的教科书 LRU：heights 数组每帧要对**全部**
 * id 做一次 get（10k 条就是每帧 10k 次），每次提升都是一次 Map delete + set，
 * 白白多出几毫秒/帧的滚动成本，而它保护的只是"某个很久没写、只在读的行别被淘汰"。
 * 所以只在写入（真的测到了新高度）时提升——写入才是"最近被用到"的可靠信号。
 */
export class RowHeightCache {
  private readonly heights = new Map<string, number>();

  /** 最多记多少行；小于 1 没有意义，构造时钳到 1 */
  readonly limit: number;

  constructor(limit: number) {
    this.limit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  }

  /** 读不提升新鲜度（见类注释的说明）；没测过的行返回 undefined，由调用方填估算值 */
  get(id: string): number | undefined {
    return this.heights.get(id);
  }

  /** 写入并提升到"最近使用"；超出上限时淘汰最久没写的那一行 */
  set(id: string, height: number): void {
    // 先删再插：Map 的迭代顺序就是插入顺序，删掉重插等于把这一行挪到队尾
    this.heights.delete(id);
    this.heights.set(id, height);
    while (this.heights.size > this.limit) {
      const oldest = this.heights.keys().next();
      if (oldest.done === true) break;
      this.heights.delete(oldest.value);
    }
  }

  get size(): number {
    return this.heights.size;
  }
}

/** 测量表默认上限：见类注释 */
export const ROW_HEIGHT_CACHE_LIMIT = 2000;
