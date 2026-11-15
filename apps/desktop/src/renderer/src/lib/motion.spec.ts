import { describe, expect, it } from "vitest";
import {
  applyMotionPreference,
  MOTION_STORAGE_KEY,
  type MotionDocument,
  type MotionPreference,
  readMotionPreference,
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
