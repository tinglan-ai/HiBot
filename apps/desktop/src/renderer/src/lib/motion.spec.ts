import { describe, expect, it } from "vitest";
import {
  applyMotionPreference,
  MOTION_STORAGE_KEY,
  type MotionDocument,
  type MotionEventSource,
  type MotionPreference,
  readMotionPreference,
  startMotionSync,
  writeMotionPreference,
} from "./motion.js";

/** 内存版 localStorage：单测环境没有 DOM，也不需要 */
function fakeStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string): string | null => data.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      data.set(key, value);
    },
    removeItem: (key: string): void => {
      data.delete(key);
    },
  };
}

function fakeDocument() {
  const attrs = new Map<string, string>();
  const doc: MotionDocument = {
    documentElement: {
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => {
        attrs.delete(name);
      },
    },
  };
  return { doc, attrs };
}

/** 假的 storage 事件源（多窗口）：只要能推一个事件进去 */
function fakeEvents() {
  const listeners = new Set<(event: { readonly key: string | null }) => void>();
  const events: MotionEventSource & { emit(key: string | null): void } = {
    addEventListener(_type: "storage", listener) {
      listeners.add(listener);
    },
    removeEventListener(_type: "storage", listener) {
      listeners.delete(listener);
    },
    emit(key) {
      for (const listener of listeners) listener({ key });
    },
  };
  return { events, count: () => listeners.size };
}

describe("动效偏好", () => {
  it("没存过、存了坏值、存储不可用都退回跟随系统", () => {
    expect(readMotionPreference(fakeStore())).toBe("system");
    expect(readMotionPreference(fakeStore({ [MOTION_STORAGE_KEY]: "nope" }))).toBe("system");
    expect(readMotionPreference(null)).toBe("system");
  });

  it("勾上「减少动效」写 reduced，取消勾选把键删掉", () => {
    const store = fakeStore();
    writeMotionPreference(store, "reduced");
    expect(store.data.get(MOTION_STORAGE_KEY)).toBe("reduced");
    expect(readMotionPreference(store)).toBe("reduced");

    writeMotionPreference(store, "system");
    // 删键而不是存 "system"：不给下次读留下无意义的残留
    expect(store.data.has(MOTION_STORAGE_KEY)).toBe(false);
    expect(readMotionPreference(store)).toBe("system");
  });

  it("存储抛错时不影响界面（读回默认、写静默失败）", () => {
    const broken = {
      getItem: (): string | null => {
        throw new Error("storage disabled");
      },
      setItem: (): void => {
        throw new Error("storage disabled");
      },
      removeItem: (): void => {
        throw new Error("storage disabled");
      },
    };
    expect(readMotionPreference(broken)).toBe("system");
    expect(() => writeMotionPreference(broken, "reduced")).not.toThrow();
  });

  it("reduced 时给 <html> 加 data-motion，跟随系统时把它摘掉", () => {
    const { doc, attrs } = fakeDocument();
    applyMotionPreference(doc, "reduced");
    expect(attrs.get("data-motion")).toBe("reduced");
    applyMotionPreference(doc, "system");
    expect(attrs.has("data-motion")).toBe(false);
  });

  it("往返一致：写进去的偏好读回来是同一个", () => {
    const store = fakeStore();
    for (const pref of ["system", "reduced"] as MotionPreference[]) {
      writeMotionPreference(store, pref);
      expect(readMotionPreference(store)).toBe(pref);
    }
  });
});

describe("跨窗口：别的窗口改了动效偏好", () => {
  it("storage 事件到达后本窗口 <html> 跟着变（另一扇窗勾上又取消）", () => {
    const store = fakeStore();
    const { doc, attrs } = fakeDocument();
    const { events } = fakeEvents();
    const stop = startMotionSync({ store, document: doc, events });

    writeMotionPreference(store, "reduced");
    events.emit(MOTION_STORAGE_KEY);
    expect(attrs.get("data-motion")).toBe("reduced");

    writeMotionPreference(store, "system");
    events.emit(MOTION_STORAGE_KEY);
    expect(attrs.has("data-motion")).toBe(false);

    stop();
  });

  it("别的键变化不理会；key 为 null（存储清空）也重新读一遍", () => {
    const store = fakeStore({ [MOTION_STORAGE_KEY]: "reduced" });
    const { doc, attrs } = fakeDocument();
    const { events } = fakeEvents();
    const stop = startMotionSync({ store, document: doc, events });

    events.emit("hibot.theme");
    expect(attrs.has("data-motion")).toBe(false);

    events.emit(null);
    expect(attrs.get("data-motion")).toBe("reduced");

    stop();
  });

  it("退订之后不再跟着变（监听不许泄漏）", () => {
    const store = fakeStore();
    const { doc, attrs } = fakeDocument();
    const { events, count } = fakeEvents();
    const stop = startMotionSync({ store, document: doc, events });
    expect(count()).toBe(1);

    stop();
    expect(count()).toBe(0);
    writeMotionPreference(store, "reduced");
    events.emit(MOTION_STORAGE_KEY);
    expect(attrs.has("data-motion")).toBe(false);
  });
});

