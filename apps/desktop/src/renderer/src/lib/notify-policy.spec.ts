import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFY_SETTINGS,
  DEFAULT_QUIET_HOURS,
  NOTIFY_BURST_WINDOW_MS,
  NOTIFY_MAX_INDIVIDUAL,
  NOTIFY_STORAGE_KEY,
  createBurst,
  formatMinuteOfDay,
  inQuietHours,
  minuteOfDay,
  parseNotifySettings,
  readNotifySettings,
  shouldNotify,
  takeBurst,
  writeNotifySettings,
  type NotifyStore,
} from "./notify-policy.js";

/** 本地时间的某个时刻：免打扰按本地钟点算，所以这里也不能用 UTC 构造 */
function at(hour: number, minute = 0): number {
  return new Date(2026, 0, 15, hour, minute, 0, 0).getTime();
}

/** 假的存储：坏 JSON、写不进去两种情况都要能造出来 */
function fakeStore(
  seed?: string,
  opts: { throwOnWrite?: boolean } = {},
): NotifyStore & { raw: () => string | null; keys: string[] } {
  let value: string | null = seed ?? null;
  const keys: string[] = [];
  return {
    getItem: () => value,
    setItem: (key, next) => {
      if (opts.throwOnWrite === true) throw new Error("QuotaExceededError");
      keys.push(key);
      value = next;
    },
    raw: () => value,
    keys,
  };
}

const base = {
  hidden: true,
  focused: false,
  alreadyNotified: false,
  quietHours: DEFAULT_QUIET_HOURS,
  enabled: true,
};

describe("该不该弹", () => {
  it("窗口在后台、非免打扰时段就弹，并说明理由是 ok", () => {
    expect(shouldNotify({ ...base, now: at(15) })).toEqual({ notify: true, reason: "ok" });
  });

  it("窗口在前台不弹：审批卡就在眼前，系统通知是重复提醒", () => {
    expect(shouldNotify({ ...base, now: at(15), hidden: false, focused: true })).toEqual({
      notify: false,
      reason: "foreground",
    });
  });

  it("隐藏但仍有焦点（刚点过任务栏）也算前台", () => {
    // hidden 为 true 时一定弹：这条钉住"两个条件都要看"的实现，别只用 focused
    expect(shouldNotify({ ...base, now: at(15), hidden: true, focused: true }).notify).toBe(true);
  });

  it("同一个审批弹过就不再弹（重连会重放同一条事件）", () => {
    expect(shouldNotify({ ...base, now: at(15), alreadyNotified: true })).toEqual({
      notify: false,
      reason: "already-notified",
    });
  });

  it("总开关关掉时一律不弹，即使前台/已弹这些条件都满足", () => {
    expect(shouldNotify({ ...base, now: at(15), enabled: false })).toEqual({ notify: false, reason: "disabled" });
  });
});

describe("免打扰时段", () => {
  it("跨午夜窗口：22:00 到次日 08:00 之内都不弹", () => {
    for (const now of [at(22, 0), at(23, 59), at(0, 0), at(3, 30), at(7, 59)]) {
      expect(shouldNotify({ ...base, now })).toEqual({ notify: false, reason: "quiet-hours" });
    }
  });

  it("边界是左闭右开：21:59 还弹，08:00 已经该弹了", () => {
    expect(shouldNotify({ ...base, now: at(21, 59) }).notify).toBe(true);
    expect(shouldNotify({ ...base, now: at(8, 0) }).notify).toBe(true);
  });

  it("用户关掉免打扰之后，深夜也照弹", () => {
    expect(shouldNotify({ ...base, now: at(23, 30), quietHours: null })).toEqual({ notify: true, reason: "ok" });
  });

  it("不跨午夜的窗口（12:00–13:00）也按区间算，不会因为不跨午夜就失效", () => {
    const noon = { start: 12 * 60, end: 13 * 60 };
    expect(inQuietHours(at(12, 30), noon)).toBe(true);
    expect(inQuietHours(at(11, 59), noon)).toBe(false);
    expect(inQuietHours(at(13, 0), noon)).toBe(false);
  });

  it("两端相同的窗口当没有免打扰（否则一整天都不弹）", () => {
    expect(inQuietHours(at(23), { start: 0, end: 0 })).toBe(false);
  });

  it("分钟数与文案：22:00 就是 1320，反向格式化回同一个词", () => {
    expect(minuteOfDay(at(22))).toBe(1320);
    expect(formatMinuteOfDay(1320)).toBe("22:00");
    expect(formatMinuteOfDay(8 * 60)).toBe("08:00");
    expect(formatMinuteOfDay(-5)).toBe("00:00");
    expect(formatMinuteOfDay(99999)).toBe("23:59");
  });
});

describe("连发上限与摘要", () => {
  it("前 6 条各自单独弹", () => {
    let state = createBurst(at(15));
    for (let i = 0; i < NOTIFY_MAX_INDIVIDUAL; i += 1) {
      const take = takeBurst(state, at(15));
      expect(take.kind).toBe("individual");
      state = take.state;
    }
    expect(state).toMatchObject({ shown: NOTIFY_MAX_INDIVIDUAL, merged: 0 });
  });

  it("第 7 条变成摘要，之后每多一条就更新同一个摘要（数字跟着长）", () => {
    let state = createBurst(at(15));
    for (let i = 0; i < NOTIFY_MAX_INDIVIDUAL; i += 1) state = takeBurst(state, at(15)).state;

    const seventh = takeBurst(state, at(15));
    expect(seventh).toMatchObject({ kind: "summary", merged: 1 });
    state = seventh.state;

    const eighth = takeBurst(state, at(15));
    expect(eighth).toMatchObject({ kind: "summary", merged: 2 });
    // 单独弹过的条数封顶，不会继续涨
    expect(eighth.state.shown).toBe(NOTIFY_MAX_INDIVIDUAL);
  });

  it("窗口过期后重新开始：一分钟之后又是一条独立通知", () => {
    let state = createBurst(at(15));
    for (let i = 0; i < NOTIFY_MAX_INDIVIDUAL + 2; i += 1) state = takeBurst(state, at(15)).state;
    const later = at(15) + NOTIFY_BURST_WINDOW_MS;
    expect(takeBurst(state, later)).toMatchObject({ kind: "individual" });
  });

  it("系统时钟往回跳时不把上限锁死（否则从此再也收不到通知）", () => {
    let state = createBurst(at(15));
    for (let i = 0; i < NOTIFY_MAX_INDIVIDUAL; i += 1) state = takeBurst(state, at(15)).state;
    expect(takeBurst(state, at(15) - 5_000)).toMatchObject({ kind: "individual" });
  });
});

describe("通知偏好的落盘", () => {
  it("没存过就是默认：总开关开、免打扰 22:00–08:00", () => {
    expect(readNotifySettings(fakeStore())).toEqual(DEFAULT_NOTIFY_SETTINGS);
    expect(readNotifySettings(null)).toEqual(DEFAULT_NOTIFY_SETTINGS);
  });

  it("关掉免打扰存成 null，读回来仍然是关（不能退化成默认窗口）", () => {
    const store = fakeStore();
    expect(writeNotifySettings(store, { quietHours: null }).quietHours).toBeNull();
    expect(readNotifySettings(store).quietHours).toBeNull();
    // 落盘的键名钉死：E2E 与用户手改 localStorage 都按这个名字找
    expect(store.keys).toEqual([NOTIFY_STORAGE_KEY]);
    expect(JSON.parse(store.raw() ?? "{}")).toMatchObject({ quietHours: null });
  });

  it("只改总开关时不动免打扰窗口", () => {
    const store = fakeStore(JSON.stringify({ enabled: true, quietHours: { start: 60, end: 120 } }));
    expect(writeNotifySettings(store, { enabled: false })).toEqual({
      enabled: false,
      quietHours: { start: 60, end: 120 },
    });
  });

  it("坏 JSON、越界分钟、类型不对一律回默认，不抛", () => {
    expect(readNotifySettings(fakeStore("{oops"))).toEqual(DEFAULT_NOTIFY_SETTINGS);
    expect(parseNotifySettings({ enabled: "yes" })).toEqual(DEFAULT_NOTIFY_SETTINGS);
    expect(parseNotifySettings({ quietHours: { start: -1, end: 99_999 } })).toEqual(DEFAULT_NOTIFY_SETTINGS);
    expect(parseNotifySettings({ quietHours: null })).toEqual({ enabled: true, quietHours: null });
  });

  it("存储被禁（写就抛）时返回值仍然是改过的，界面不会假装没改", () => {
    const store = fakeStore(undefined, { throwOnWrite: true });
    expect(writeNotifySettings(store, { enabled: false }).enabled).toBe(false);
  });
});
