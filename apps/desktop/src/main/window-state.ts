/**
 * 窗口尺寸/位置的记忆与"拉回可见区域"（HIB-145）。
 *
 * 这块最容易出的 bug 不是"记不住"，而是"记住了但屏幕没了"：用户把窗口拖到副屏、
 * 拔掉副屏，下次启动窗口落在一块不存在的坐标上——进程在跑、日志一切正常，
 * 用户看到的是"双击没反应"（P-01 的现场就是这个样子）。
 * 所以恢复只认一条原则：算完的结果必须落在某块真实存在的屏幕工作区里。
 *
 * 这里不 import electron：纯函数才好单测，main/index.ts 负责把真实显示器喂进来。
 */

/** 记住的窗口状态。尺寸/坐标都是 DIP（Electron 的 getNormalBounds 口径），和 BrowserWindow 选项同源 */
export interface WindowState {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

/** 屏幕工作区（Electron display.workArea 的子集）：不含任务栏/程序坞 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLike {
  workArea: Rect;
}

/**
 * 与 createWindow 的 minWidth/minHeight 同源：恢复的尺寸小于它就没有输入框和对话区了。
 * 抽成常量是因为"最小值"曾经在两处各写一遍，改一处忘一处就会恢复出一个卡片大小的窗口。
 */
export const MIN_WIDTH = 720;
export const MIN_HEIGHT = 600;

/** 首次启动（没有记忆、或用户关掉了"记住窗口"）的尺寸 */
export const DEFAULT_WIDTH = 1280;
export const DEFAULT_HEIGHT = 820;

/** 标题栏横竖都得露出这么多才拖得动：横向 120px 够抓、纵向 32px 是标题栏的常见高度 */
const GRAB_WIDTH = 120;
const GRAB_HEIGHT = 32;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 校验落盘的那份状态。
 *
 * 磁盘上的 JSON 可能被手改过、被旧版本写过、被断电截断——任何一个 NaN 传给
 * BrowserWindow 都会得到一个画不出来也没法拖的窗口，所以宁可当"没记住"。
 */
export function parseWindowState(raw: unknown): WindowState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  const width = finiteNumber(record.width);
  const height = finiteNumber(record.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < 1 || height < 1) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height), maximized: record.maximized === true };
}

function intersectArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  // 只是擦边不算重叠：贴边 1px 的窗口仍然等于"用户看不见它"
  return w > 0 && h > 0 ? w * h : 0;
}

/** 尺寸既不能小于最小值，也不能大于所在工作区；工作区比最小值还小时以工作区为准 */
function sizeInto(size: number, limit: number): number {
  return Math.min(Math.max(Math.round(size), Math.min(MIN_WIDTH, limit)), limit);
}

function heightInto(size: number, limit: number): number {
  return Math.min(Math.max(Math.round(size), Math.min(MIN_HEIGHT, limit)), limit);
}

function centered(state: WindowState, work: Rect): WindowState {
  const width = sizeInto(state.width, work.width);
  const height = heightInto(state.height, work.height);
  return {
    x: Math.round(work.x + (work.width - width) / 2),
    y: Math.round(work.y + (work.height - height) / 2),
    width,
    height,
    maximized: state.maximized,
  };
}

/**
 * 标题栏是否抓得到。
 *
 * 判的是"顶边那一条"而不是整个矩形：跨在两块屏幕上的窗口是正常用法，
 * 只要标题栏还在一整块屏幕里，就不该为了"完全可见"把它拽回单屏。
 */
function titleBarGrabbable(rect: Rect, work: Rect): boolean {
  if (rect.y < work.y || rect.y + GRAB_HEIGHT > work.y + work.height) return false;
  const visible = Math.min(rect.x + rect.width, work.x + work.width) - Math.max(rect.x, work.x);
  return visible >= Math.min(GRAB_WIDTH, rect.width);
}

/**
 * 把记忆状态落成"一定看得见"的窗口状态。
 *
 * @param state 磁盘上记住的状态；null = 没有记忆（首次启动 / 用户关掉了记忆）
 * @param displays 显示器工作区，**第一个必须是主屏**——坐标不属于任何屏幕时靠它兜底
 *
 * 三步：挑与记忆矩形重叠最多的那块屏 → 尺寸夹进它的工作区 → 位置能不动就不动，
 * 抓不到标题栏时才夹回来；一块屏都不重叠说明那是块已经拔掉的副屏，回主屏居中。
 */
export function clampToVisibleScreen(state: WindowState | null, displays: readonly DisplayLike[]): WindowState {
  const workAreas = displays.map((d) => d.workArea).filter((w) => w.width > 0 && w.height > 0);
  // 一个显示器都读不到（无头/远程会话）：按默认尺寸在原点摆一个，总比 NaN 强
  const primary = workAreas[0] ?? { x: 0, y: 0, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  const wanted = state ?? { x: primary.x, y: primary.y, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, maximized: false };
  // 没有记忆就不该"恢复"到某个坐标：直接在主屏居中，别让默认尺寸贴着左上角出现
  if (state === null) return centered(wanted, primary);

  let target: Rect | null = null;
  let best = 0;
  for (const work of workAreas) {
    const area = intersectArea(wanted, work);
    if (area > best) {
      best = area;
      target = work;
    }
  }

  if (target === null) return centered(wanted, primary);

  const width = sizeInto(wanted.width, target.width);
  const height = heightInto(wanted.height, target.height);
  const rect = { x: wanted.x, y: wanted.y, width, height };

  if (titleBarGrabbable(rect, target)) {
    return { x: wanted.x, y: wanted.y, width, height, maximized: wanted.maximized };
  }

  // 只剩个角露在屏幕上（或者干脆只擦到边）：平移进这块屏，别让用户去"找窗口"
  return {
    x: Math.min(Math.max(wanted.x, target.x), target.x + target.width - width),
    y: Math.min(Math.max(wanted.y, target.y), target.y + target.height - height),
    width,
    height,
    maximized: wanted.maximized,
  };
}
