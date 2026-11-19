/**
 * 窗口尺寸/位置的记忆与"拉回可见区域"（HIB-145）。
 *
 * 这块最容易出的 bug 不是"记不住"，而是"记住了但屏幕没了"：用户把窗口拖到副屏、
 * 拔掉副屏，下次启动窗口落在一块不存在的坐标上——进程在跑、日志一切正常，
 * 用户看到的是"双击没反应"（P-01 的现场就是这个样子）。
 * 所以恢复只认一条原则：算完的结果必须落在某块真实存在的屏幕工作区里。
 *
 * 这里不 import electron：纯函数才好单测，main/index.ts 负责把真实显示器喂进来。
 *
 * 多窗口（ADR-0012）之后多了一件"按窗口序号记住布局"的事：ui.json 里的
 * `windows: [{...} | null]` 每个槽位存一扇窗口的矩形，槽位号由 main/windows.ts 分配。
 * 读的时候兼容旧字段 `window`（1.x 只写过单个），直接把那个矩形当 0 号槽位。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MAX_WINDOWS } from "./windows.js";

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

/** 新窗口相对最近那扇往右下挪的距离：32px 是级联的常见步长，挪完标题栏仍然完全露在外面 */
export const CASCADE_STEP = 32;

/**
 * 新窗口的位置与尺寸：沿用最近那扇窗口的尺寸，往右下挪一步。
 *
 * 为什么不直接兜回"主屏居中"：用户按 Ctrl+Shift+N 是想并排看两件事，叠在原位上
 * 等于什么都没发生。maximized 一律置 false——新窗口一出生就最大化，用户第一反应是
 * "我开的窗口呢"。算完必须再过 clampToVisibleScreen：级联两次就可能挪出屏幕，
 * 那是 P-01（双击没反应）的另一条来路。
 */
export function cascade(state: WindowState, step: number = CASCADE_STEP): WindowState {
  return {
    x: state.x + step,
    y: state.y + step,
    width: state.width,
    height: state.height,
    maximized: false,
  };
}

/** 按槽位排的窗口布局：索引 = 槽位号（见 main/windows.ts 的 nextSlot），null = 这个槽位没记忆 */
export type WindowLayout = readonly (WindowState | null)[];

/**
 * 校验落盘的布局。
 *
 * `windows` 存在就以它为准；没有（1.x 写的文件、或者用户手改过）就退回旧字段 `window`
 * 当 0 号槽位——不兼容的话，升级后用户的第一扇窗口会突然落到屏幕中间，
 * 看起来就像"位置记忆坏了"。
 *
 * 槽位数量封顶 MAX_WINDOWS：同时活着的窗口不会超过这个数，而一个被手改成几十万项的
 * 数组没必要整份解析进内存。
 */
export function parseWindowLayout(raw: unknown): (WindowState | null)[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  if (Array.isArray(record.windows)) {
    return record.windows.slice(0, MAX_WINDOWS).map((entry) => parseWindowState(entry));
  }
  const legacy = parseWindowState(record.window);
  return legacy === null ? [] : [legacy];
}

function readRawUi(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    // 文件不存在是首次启动的常态；坏 JSON 也只是"这次用默认位置"，不值得记日志
    return {};
  }
}

/** 读窗口布局。file 是 ui.json 的完整路径（调用方从 ui-prefs.ts 的 uiPrefsFile 拿） */
export function readWindowLayout(file: string): (WindowState | null)[] {
  return parseWindowLayout(readRawUi(file));
}

/**
 * 原子写：先写同目录的临时文件再 rename。
 *
 * 这里有一份和 ui-prefs.ts 同形的实现：那边的 writeAtomic 是私有的，而它只收
 * Partial<UiPrefs>（五个偏好键），把窗口数组硬塞进去会让类型说谎。两处守的是同一条：
 * 写到一半崩溃不能留下一个被截断的 ui.json——下次启动会把主题、托盘选择一起丢。
 */
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    // 临时文件不能留在数据目录里：下次 rename 拿到半个文件会一起坏掉
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 删不掉就算了，值得说的失败在上面那个 throw 里
    }
    throw error;
  }
}

/**
 * 写回布局。
 *
 * 同时把 0 号槽位写进旧字段 `window`：还没升级的旧版本只认它，至少记得主窗口位置。
 * 文件里其余键原样保留（偏好都在这个文件里）。
 *
 * 失败不报：这是关窗/退出路径上的收尾动作，弹不出任何东西，记了也没人看得见。
 */
export function writeWindowLayout(file: string, layout: WindowLayout): void {
  const current = readRawUi(file);
  const slots = layout.slice(0, MAX_WINDOWS).map((state) => state ?? null);
  try {
    writeAtomic(file, JSON.stringify({ ...current, window: slots[0] ?? null, windows: slots }, null, 2) + "\n");
  } catch {
    // 忽略：记不住只是下次窗口开在默认位置
  }
}
