/**
 * 多窗口注册表（ADR-0012）。
 *
 * 在它之前"找窗口"只有一条路：模块级的 mainWindow 单例。多窗口之后那句话就不成立了——
 * 深链、托盘、单实例、托盘「新建对话」问的都是"最近那扇窗口在哪"，而单例只能回答
 * "最后创建的那扇"：用户在 B 里打字，托盘点「打开 HiBot」却弹出 A，就是这条分支写错的现场。
 *
 * 这里**故意不 import electron**：真实 BrowserWindow 在 vitest 里起不来，而
 * "焦点该给谁、新窗口落在哪个槽位、关掉之后谁排前面"全是纯逻辑，用假窗口
 * （见 windows.spec.ts）就能一路测完。真正的 new BrowserWindow / show / hide 留在 main/index.ts。
 */

/** 注册表只用到这两个成员：抽成接口是为了单测能塞假窗口 */
export interface WindowLike {
  readonly id: number;
  isDestroyed(): boolean;
}

/**
 * 同时存在的窗口上限。
 *
 * 按住 Ctrl+Shift+N 时 keydown 会按系统重复率连发（30 次/秒量级），没有这道闸，
 * 一次手滑就是几十个渲染进程，机器直接卡死。到顶时调用方改为聚焦最近那扇。
 */
export const MAX_WINDOWS = 8;

export interface WindowRegistry<T extends WindowLike> {
  /** 开窗前先取槽位：窗口位置由该槽位的记忆算出来，所以槽位必须先于窗口存在 */
  nextSlot(): number;
  /**
   * 登记一扇窗口。slot 必须来自 nextSlot()：那个号决定它恢复哪一组位置记忆。
   * 槽位不是窗口 id——id 每次启动都变，而"第几扇窗口的矩形"要跨启动稳定（见 window-state.ts）。
   */
  add(win: T, slot: number): void;
  remove(id: number): void;
  get(id: number): T | undefined;
  slotOf(id: number): number | undefined;
  /** 记下谁刚获得焦点。只认已登记的窗口：focus 事件可能晚于 closed 到达 */
  noteFocused(id: number): void;
  /** 最近可用的窗口：最后获得焦点的那个；它没了（或从未有过焦点）就退到最近新建的那个 */
  recent(): T | undefined;
  /** 活着的窗口，按创建顺序 */
  list(): readonly T[];
  count(): number;
}

interface Entry<T> {
  win: T;
  slot: number;
}

export function createWindowRegistry<T extends WindowLike>(): WindowRegistry<T> {
  /** Map 的迭代顺序就是插入顺序 = 创建顺序，"最近新建"直接靠它 */
  const windows = new Map<number, Entry<T>>();
  let focusedId: number | null = null;

  const alive = (entry: Entry<T>): boolean => !entry.win.isDestroyed();

  return {
    nextSlot(): number {
      // 最小空闲号：关掉窗口 1 之后再开一扇，它会接回 1 号槽位的位置记忆，
      // 而不是一路把槽位号涨上去（那样每次开关窗口都记一个新的默认位置）
      const used = new Set<number>();
      for (const entry of windows.values()) used.add(entry.slot);
      let slot = 0;
      while (used.has(slot)) slot += 1;
      return slot;
    },

    add(win, slot): void {
      windows.set(win.id, { win, slot });
    },

    remove(id): void {
      windows.delete(id);
      // 焦点记号指向一扇已经不存在的窗口时清掉：否则 recent() 会一直去查一个死 id
      if (focusedId === id) focusedId = null;
    },

    get(id): T | undefined {
      return windows.get(id)?.win;
    },

    slotOf(id): number | undefined {
      return windows.get(id)?.slot;
    },

    noteFocused(id): void {
      if (windows.has(id)) focusedId = id;
    },

    recent(): T | undefined {
      const focused = focusedId === null ? undefined : windows.get(focusedId);
      if (focused !== undefined && alive(focused)) return focused.win;
      // 焦点回退：无头模式（E2E / 截图）里窗口从不真正获得焦点，此时"最近"
      // 只能按创建顺序算——E2E 的深链用例全靠这条兜底，不能返回 undefined
      const live = [...windows.values()].filter(alive);
      const last = live[live.length - 1];
      return last === undefined ? undefined : last.win;
    },

    list(): readonly T[] {
      return [...windows.values()].filter(alive).map((entry) => entry.win);
    },

    count(): number {
      return windows.size;
    },
  };
}
