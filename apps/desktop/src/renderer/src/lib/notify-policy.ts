/**
 * 通知策略（HIB-146/147）：什么时候该弹、什么时候该合并成一条。
 *
 * 为什么单独成文件而不是写在 hook 里：这两件事只能靠"边界"验证——22:00 整、08:00 整、
 * 跨午夜、第 6 条和第 7 条。混在 React hook 里测不了（没有 jsdom），而它们恰好是
 * 一旦算错就会半夜把人叫醒的部分。所以判定做成纯函数，hook 只负责调用与降级。
 */

/** 免打扰窗口。用"当天第几分钟"而不是 "22:00" 字符串：比较大小是唯一要做的事，不引入解析 */
export interface QuietHours {
  /** 起始分钟，含（0–1439） */
  start: number;
  /** 结束分钟，不含（0–1439）；小于 start 表示跨午夜 */
  end: number;
}

/** 22:00–08:00：用户下班到上班之间不该被"有个命令想跑"叫醒 */
export const DEFAULT_QUIET_HOURS: QuietHours = { start: 22 * 60, end: 8 * 60 };

/** 短时间内的上限。超过就合并成一条摘要，而不是继续刷屏 */
export const NOTIFY_MAX_INDIVIDUAL = 6;

/** 上限的统计窗口：一分钟内连着来 7 条才叫"刷屏"，隔几分钟来一条是正常节奏 */
export const NOTIFY_BURST_WINDOW_MS = 60_000;

/**
 * 摘要通知的 tag。
 *
 * tag 是操作系统的"同一条通知"语义：用同一个 tag 再发一次，老的那条被替换，
 * 通知中心里始终只有一条"还有 N 条在等你"。这条不能跟审批 id 撞——
 * 审批 id 当 tag 用（见 hook），撞了会把某条真实审批的提示吃掉。
 */
export const NOTIFY_SUMMARY_TAG = "hibot-approvals-summary";

export type NotifyReason = "ok" | "disabled" | "foreground" | "already-notified" | "quiet-hours";

export interface NotifyPolicyInput {
  /** 判定时刻（epoch 毫秒）。免打扰窗口按本地时间算，所以注入一个数而不是 Date */
  now: number;
  /** 窗口是否被隐藏（document.hidden） */
  hidden: boolean;
  /** 窗口是否持有焦点（document.hasFocus） */
  focused: boolean;
  /** 这个审批是否已经弹过（审批事件会因重连重放重复到达） */
  alreadyNotified: boolean;
  /** null = 用户关掉了免打扰 */
  quietHours: QuietHours | null;
  /** 系统通知总开关 */
  enabled: boolean;
}

export interface NotifyVerdict {
  notify: boolean;
  /** 为什么不弹。不是为了给用户看，是让失败能被复现的用例直接断言 */
  reason: NotifyReason;
}

/** 本地时间的"当天第几分钟"：免打扰是"晚上十点"，不是"UTC 14 点" */
export function minuteOfDay(now: number): number {
  const at = new Date(now);
  return at.getHours() * 60 + at.getMinutes();
}

/**
 * 当前是否落在免打扰窗口里。
 *
 * 跨午夜是默认情况（22:00–08:00），也是这类窗口唯一容易写错的地方：
 * start > end 时必须用"或"（在午夜前 或 在午夜后），用"与"会得到一个空窗口——
 * 测起来像功能正常，实际上整夜都在弹。
 */
export function inQuietHours(now: number, quiet: QuietHours): boolean {
  const minute = minuteOfDay(now);
  if (quiet.start === quiet.end) return false; // 零长窗口：用户把两端填成一样，当"没有免打扰"
  if (quiet.start < quiet.end) return minute >= quiet.start && minute < quiet.end;
  return minute >= quiet.start || minute < quiet.end;
}

/** "22:00"。设置面板与提示文案共用，避免两处各格式化一次 */
export function formatMinuteOfDay(minute: number): string {
  const clamped = Math.min(Math.max(Math.trunc(minute), 0), 24 * 60 - 1);
  const hour = String(Math.floor(clamped / 60)).padStart(2, "0");
  const rest = String(clamped % 60).padStart(2, "0");
  return `${hour}:${rest}`;
}

/**
 * 该不该弹这一条。
 *
 * 判定顺序就是用户能感知到的优先顺序：关掉了就不再谈别的；人就在界面前也不必弹；
 * 弹过的不能弹第二次；最后才看是不是深夜。
 */
export function shouldNotify(input: NotifyPolicyInput): NotifyVerdict {
  if (!input.enabled) return { notify: false, reason: "disabled" };
  // 前台 = 用户看得见审批卡，再来一条系统通知就是重复打扰
  if (!input.hidden && input.focused) return { notify: false, reason: "foreground" };
  if (input.alreadyNotified) return { notify: false, reason: "already-notified" };
  if (input.quietHours !== null && inQuietHours(input.now, input.quietHours)) {
    return { notify: false, reason: "quiet-hours" };
  }
  return { notify: true, reason: "ok" };
}

/**
 * 连发上限的状态机（纯数据，调用方自己拿着）。
 *
 * 为什么不做成模块级单例：hook 里就有一个实例，测试要能造好几个互不干扰的现场。
 */
export interface BurstState {
  windowStart: number;
  /** 本窗口里已经单独弹了几条 */
  shown: number;
  /** 本窗口里被折叠进摘要的条数 */
  merged: number;
}

export interface BurstTake {
  state: BurstState;
  /** individual = 单独一条；summary = 更新那条摘要 */
  kind: "individual" | "summary";
  /** 摘要正文里的数字（kind 为 individual 时是 0） */
  merged: number;
}

export function createBurst(startedAt: number): BurstState {
  return { windowStart: startedAt, shown: 0, merged: 0 };
}

/**
 * 记一条通知，并告诉调用方它该怎么呈现。
 *
 * 窗口过期或系统时钟往回跳（NTP 校时）都重新开窗：拿负的时间差做判断会让
 * 上限永久生效——用户从此再也收不到通知，而且没有任何报错。
 */
export function takeBurst(state: BurstState, now: number): BurstTake {
  const expired = now < state.windowStart || now - state.windowStart >= NOTIFY_BURST_WINDOW_MS;
  const base = expired ? createBurst(now) : state;
  if (base.shown < NOTIFY_MAX_INDIVIDUAL) {
    return { state: { ...base, shown: base.shown + 1 }, kind: "individual", merged: 0 };
  }
  const merged = base.merged + 1;
  return { state: { ...base, merged }, kind: "summary", merged };
}

// ---------- 偏好落盘（localStorage: hibot.notify） ----------

/**
 * 为什么这份偏好不进 ui.json：那边（main/ui-prefs.ts）是"回"这一支线的文件，
 * 而 ui.json 的字段是白名单写死的（pickUiPatch 只认四个键），加一个字段要动
 * 主进程的读写与校验三处。免打扰只有渲染器自己用得上（弹不弹是渲染器的决定），
 * 走 localStorage 就够，代价是"换机器/清缓存后回到默认"——默认是开着免打扰，可以接受。
 */
export const NOTIFY_STORAGE_KEY = "hibot.notify";

export interface NotifySettings {
  /** 系统通知总开关 */
  enabled: boolean;
  /** null = 关掉免打扰 */
  quietHours: QuietHours | null;
}

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = {
  enabled: true,
  quietHours: DEFAULT_QUIET_HOURS,
};

/** 只用到这两个方法：单测传假实现，不必引 jsdom */
export interface NotifyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function isMinute(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 24 * 60;
}

/**
 * 读一份候选值（parse 过的 JSON）。
 *
 * quietHours 的三种写法含义不同，必须分开：缺键 = 从没设置过（用默认窗口），
 * null = 用户明确关掉了，对象 = 自定义窗口。把 null 当成"缺键"会让用户关不掉免打扰，
 * 而把缺键当成"关掉"会让所有人默认都不受保护。
 */
export function parseNotifySettings(raw: unknown): NotifySettings {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_NOTIFY_SETTINGS };
  const record = raw as Record<string, unknown>;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : DEFAULT_NOTIFY_SETTINGS.enabled;
  let quietHours: QuietHours | null = DEFAULT_QUIET_HOURS;
  if (record.quietHours === null) {
    quietHours = null;
  } else if (typeof record.quietHours === "object") {
    const window = record.quietHours as { start?: unknown; end?: unknown };
    if (isMinute(window.start) && isMinute(window.end)) {
      quietHours = { start: window.start, end: window.end };
    }
  }
  return { enabled, quietHours };
}

export function readNotifySettings(store: NotifyStore | null): NotifySettings {
  if (store === null) return { ...DEFAULT_NOTIFY_SETTINGS };
  try {
    const text = store.getItem(NOTIFY_STORAGE_KEY);
    if (text === null || text === "") return { ...DEFAULT_NOTIFY_SETTINGS };
    return parseNotifySettings(JSON.parse(text));
  } catch {
    // 坏 JSON / 存储被禁：回到默认值。通知设置不值得让设置面板打不开
    return { ...DEFAULT_NOTIFY_SETTINGS };
  }
}

/**
 * 写一份偏好，返回写完之后的事实。
 *
 * 写不进去也不抛：这只影响"下次还记不记得"，界面上的勾选框已经变了。
 */
export function writeNotifySettings(store: NotifyStore | null, patch: Partial<NotifySettings>): NotifySettings {
  const current = readNotifySettings(store);
  const next: NotifySettings = {
    enabled: patch.enabled ?? current.enabled,
    quietHours: patch.quietHours === undefined ? current.quietHours : patch.quietHours,
  };
  if (store === null) return next;
  try {
    store.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式/配额满：这次不生效，界面照常
  }
  return next;
}

/** 渲染器里的那座存储。取不到就是 null（设置面板与单测都不该为此炸掉） */
export function browserNotifyStore(): NotifyStore | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
