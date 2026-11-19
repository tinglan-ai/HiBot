import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HibotClient } from "./client.js";
import { SettingsPanel } from "../features/settings/components/settings-panel.js";
import {
  ACCENT_STORAGE_KEY,
  DEFAULT_THEME,
  THEME_ACCENTS,
  THEME_STORAGE_KEY,
  applyTheme,
  getTheme,
  initTheme,
  readTheme,
  resolveTheme,
  setTheme,
  subscribeTheme,
  toggleTheme,
  writeTheme,
  type StorageEventSource,
  type SystemThemeMedia,
  type ThemeDocument,
  type ThemeStore,
} from "./theme.js";

/**
 * 主题模块的行为。
 *
 * 环境没有 DOM（仓库不引 jsdom），所以 <html>、localStorage、matchMedia 都用最小假实现：
 * 被测的是"读到什么值就算什么主题""系统变了要不要重算"这些判断，
 * 而不是浏览器真的把 CSS 画成什么样——那个交给 e2e/theme.spec.ts。
 */

interface FakeStore extends ThemeStore {
  data: Map<string, string>;
  throwOnRead: boolean;
}

function makeStore(initial: Record<string, string> = {}): FakeStore {
  const data = new Map(Object.entries(initial));
  const store: FakeStore = {
    data,
    throwOnRead: false,
    getItem(key) {
      // 隐私模式下 getItem 会抛：主题偏好不允许把界面带崩
      if (store.throwOnRead) throw new Error("storage disabled");
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
  return store;
}

interface FakeDocument extends ThemeDocument {
  attrs: Map<string, string>;
  styles: Map<string, string>;
}

function makeDocument(): FakeDocument {
  const attrs = new Map<string, string>();
  const styles = new Map<string, string>();
  return {
    attrs,
    styles,
    documentElement: {
      setAttribute(name, value) {
        attrs.set(name, value);
      },
      style: {
        setProperty(name, value) {
          styles.set(name, value);
        },
      },
    },
  };
}

interface FakeMedia extends SystemThemeMedia {
  matches: boolean;
  set(next: boolean): void;
  listenerCount(): number;
}

function makeMedia(initial: boolean): FakeMedia {
  const listeners = new Set<() => void>();
  const media: FakeMedia = {
    matches: initial,
    addEventListener(_type: "change", listener: () => void) {
      listeners.add(listener);
    },
    removeEventListener(_type: "change", listener: () => void) {
      listeners.delete(listener);
    },
    // 伪造"用户在系统设置里切了深色"
    set(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener();
    },
    listenerCount() {
      return listeners.size;
    },
  };
  return media;
}

/**
 * 假的 storage 事件源（多窗口）：窗口对象只需要这两个方法与"推一个事件进去"。
 * 不引 jsdom 的理由和别处一样——被测的是"收到事件之后怎么处理"，不是浏览器怎么派发。
 */
interface FakeEvents extends StorageEventSource {
  emit(key: string | null): void;
  listenerCount(): number;
}

function makeEvents(): FakeEvents {
  const listeners = new Set<(event: { readonly key: string | null }) => void>();
  return {
    addEventListener(_type: "storage", listener: (event: { readonly key: string | null }) => void) {
      listeners.add(listener);
    },
    removeEventListener(_type: "storage", listener: (event: { readonly key: string | null }) => void) {
      listeners.delete(listener);
    },
    emit(key: string | null) {
      for (const listener of listeners) listener({ key });
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

/** 一次 initTheme 的全套依赖，返回假环境里那几样，方便断言 */
function initWith(options: { stored?: Record<string, string>; systemDark?: boolean } = {}) {
  const store = makeStore(options.stored ?? {});
  const document = makeDocument();
  const media = makeMedia(options.systemDark ?? false);
  const events = makeEvents();
  initTheme({ store, document, media, events });
  return { store, document, media, events };
}

describe("readTheme", () => {
  it("没存过时是跟随系统 + 暖紫", () => {
    expect(readTheme(makeStore())).toEqual({ mode: "system", accent: "violet" });
  });

  it("读到不认识的值就退回默认，不猜它想说什么", () => {
    // 旧版本残留、手写的 JSON、大小写不对、空串——都算坏值
    for (const bad of ['{"mode":"dark"}', "DARK", "neon", "", "null"]) {
      expect(readTheme(makeStore({ [THEME_STORAGE_KEY]: bad }))).toEqual({
        mode: DEFAULT_THEME.mode,
        accent: DEFAULT_THEME.accent,
      });
    }
    expect(readTheme(makeStore({ [ACCENT_STORAGE_KEY]: "magenta" })).accent).toBe("violet");
  });

  it("getItem 抛错也不能把界面带崩", () => {
    const store = makeStore();
    store.throwOnRead = true;
    expect(() => readTheme(store)).not.toThrow();
    expect(readTheme(store)).toEqual({ mode: "system", accent: "violet" });
  });

  it("store 为 null（存储被禁）也走默认值", () => {
    expect(readTheme(null)).toEqual({ mode: "system", accent: "violet" });
  });
});

describe("writeTheme", () => {
  it("选了浅色/深色就存字符串", () => {
    const store = makeStore();
    writeTheme(store, { mode: "dark" });
    expect(store.data.get(THEME_STORAGE_KEY)).toBe("dark");
    writeTheme(store, { mode: "light" });
    expect(store.data.get(THEME_STORAGE_KEY)).toBe("light");
  });

  it("选「跟随系统」是删键，不是存一个 system", () => {
    const store = makeStore({ [THEME_STORAGE_KEY]: "dark" });
    writeTheme(store, { mode: "system" });
    expect(store.data.has(THEME_STORAGE_KEY)).toBe(false);
  });

  it("只改主题色时不碰主题键（暖紫=默认值，也不必留残留）", () => {
    const store = makeStore({ [THEME_STORAGE_KEY]: "dark" });
    writeTheme(store, { accent: "blue" });
    expect(store.data.get(ACCENT_STORAGE_KEY)).toBe("blue");
    expect(store.data.get(THEME_STORAGE_KEY)).toBe("dark");
    writeTheme(store, { accent: "violet" });
    expect(store.data.has(ACCENT_STORAGE_KEY)).toBe(false);
  });
});

describe("resolveTheme", () => {
  it("浅色与深色不听系统，跟随系统才看系统", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });
});

describe("applyTheme", () => {
  it("属性与内联 color-scheme 一起落，滚动条才跟着变色", () => {
    const document = makeDocument();
    applyTheme(document, "dark", "teal");
    expect(document.attrs.get("data-theme")).toBe("dark");
    expect(document.attrs.get("data-accent")).toBe("teal");
    expect(document.styles.get("color-scheme")).toBe("dark");
  });
});

describe("主题 store", () => {
  it("initTheme 把存储里的偏好落到 <html>", () => {
    const { document } = initWith({
      stored: { [THEME_STORAGE_KEY]: "dark", [ACCENT_STORAGE_KEY]: "rose" },
      systemDark: false,
    });
    expect(document.attrs.get("data-theme")).toBe("dark");
    expect(document.attrs.get("data-accent")).toBe("rose");
    expect(document.styles.get("color-scheme")).toBe("dark");
    expect(getTheme()).toEqual({ mode: "dark", accent: "rose", resolved: "dark" });
  });

  it("跟随系统：启动时按系统给结论", () => {
    const { document } = initWith({ systemDark: true });
    expect(document.attrs.get("data-theme")).toBe("dark");
    expect(getTheme().mode).toBe("system");
    expect(getTheme().resolved).toBe("dark");
  });

  it("跟随系统：系统偏好变了要重算并通知订阅者", () => {
    const { document, media } = initWith({ systemDark: false });
    const listener = vi.fn();
    subscribeTheme(listener);

    media.set(true);
    expect(document.attrs.get("data-theme")).toBe("dark");
    expect(document.styles.get("color-scheme")).toBe("dark");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("手选的浅色不被系统偏好抢走", () => {
    const { document, media } = initWith({
      stored: { [THEME_STORAGE_KEY]: "light" },
      systemDark: false,
    });
    media.set(true);
    expect(document.attrs.get("data-theme")).toBe("light");
    expect(getTheme().resolved).toBe("light");
  });

  it("setTheme 落属性、写存储、通知一次；同值再点不通知", () => {
    const { store, document } = initWith();
    const listener = vi.fn();
    subscribeTheme(listener);

    setTheme({ mode: "dark" });
    expect(document.attrs.get("data-theme")).toBe("dark");
    expect(store.data.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(listener).toHaveBeenCalledTimes(1);

    // 点同一个按钮不该让整棵树重渲染
    setTheme({ mode: "dark" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("换主题色只动 data-accent，主题模式不受影响", () => {
    const { document } = initWith({ stored: { [THEME_STORAGE_KEY]: "dark" } });
    setTheme({ accent: "amber" });
    expect(document.attrs.get("data-accent")).toBe("amber");
    expect(document.attrs.get("data-theme")).toBe("dark");
  });

  it("toggleTheme 循环：浅 → 深 → 跟随", () => {
    initWith({ systemDark: false });
    toggleTheme();
    expect(getTheme().mode).toBe("dark");
    toggleTheme();
    expect(getTheme().mode).toBe("system");
    // 系统是浅色，再点一下应该变深（按眼前看到的样子翻）
    toggleTheme();
    expect(getTheme().mode).toBe("dark");
  });

  it("停在「跟随」且系统是深色时，toggle 变浅而不是原地不动", () => {
    initWith({ systemDark: true });
    toggleTheme();
    expect(getTheme().mode).toBe("light");
    expect(getTheme().resolved).toBe("light");
  });

  it("重复 init 不会挂出两份系统监听", () => {
    const { media } = initWith();
    initTheme({ store: makeStore(), document: makeDocument(), media });
    expect(media.listenerCount()).toBe(1);
  });

  it("另一扇窗口改了主题：storage 事件到达后本窗口的属性与状态跟着变，订阅者被通知一次", () => {
    const { store, document, events } = initWith({ systemDark: false });
    const listener = vi.fn();
    subscribeTheme(listener);

    // 模拟"另一扇窗口在设置里选了深色 + 琥珀"：只写存储，不经过本窗口的 setTheme
    writeTheme(store, { mode: "dark", accent: "amber" });
    events.emit(THEME_STORAGE_KEY);

    expect(document.attrs.get("data-theme")).toBe("dark");
    expect(document.attrs.get("data-accent")).toBe("amber");
    expect(document.styles.get("color-scheme")).toBe("dark");
    expect(getTheme()).toEqual({ mode: "dark", accent: "amber", resolved: "dark" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("别的键变化不理会；值没变时也不重复通知", () => {
    const { document, events } = initWith();
    const listener = vi.fn();
    subscribeTheme(listener);

    events.emit("hibot.whatever");
    expect(listener).not.toHaveBeenCalled();

    // 存储里没有主题值，读回来还是默认：不该让整棵树白重渲染
    events.emit(THEME_STORAGE_KEY);
    expect(listener).not.toHaveBeenCalled();
    expect(document.attrs.get("data-theme")).toBe("light");
  });

  it("key 为 null（存储被清空）也重新读一遍：退回默认主题", () => {
    const { store, document, events } = initWith({ stored: { [THEME_STORAGE_KEY]: "dark" } });
    expect(document.attrs.get("data-theme")).toBe("dark");

    store.data.clear();
    events.emit(null);
    expect(document.attrs.get("data-theme")).toBe("light");
    expect(getTheme().mode).toBe("system");
  });

  it("重复 init 也不会挂出两份 storage 监听", () => {
    const { events } = initWith();
    initTheme({ store: makeStore(), document: makeDocument(), media: makeMedia(false), events });
    expect(events.listenerCount()).toBe(1);
  });
});
/**
 * 外观区的接线（只验结构，不验交互）。
 *
 * 90 条 E2E 靠 data-testid 找元素，这里把"该有的都在"钉住：三个主题按钮、
 * 八个色块、从网关表单里原样搬过来的动效开关。这几个 testid 一旦丢了，
 * 失败会落在别人的用例里，排查起来绕一大圈。
 * 环境没有 DOM，所以用 renderToStaticMarkup 出静态结构；点击行为由
 * e2e/theme.spec.ts 在真窗口里验。
 */
describe("设置面板的外观区", () => {
  it("三个主题按钮、八个色块、动效开关的 testid 一个不少", () => {
    // 先回到默认状态，别让前面的用例留下的深色/换色影响 aria-pressed
    initWith();
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        client: {} as HibotClient,
        motion: "system",
        onMotionChange: () => undefined,
        onClose: () => undefined,
        onSaved: () => undefined,
      }),
    );

    for (const mode of ["light", "dark", "system"]) {
      expect(html).toContain(`data-testid="theme-mode-${mode}"`);
    }
    expect(html.match(/class="appearance__segment"/g)?.length).toBe(3);
    // 默认「跟随系统」：三个按钮里恰好一个被按下
    expect(html.match(/aria-pressed="true"/g)?.length).toBe(2); // 一个主题 + 一个主题色

    for (const accent of THEME_ACCENTS) {
      expect(html).toContain(`data-testid="accent-${accent.id}"`);
      // 色块只有颜色，名字必须给到读屏
      expect(html).toContain(`aria-label="主题色：${accent.label}"`);
    }
    expect(html.match(/class="accent-swatch"/g)?.length).toBe(THEME_ACCENTS.length);

    // 动效开关挪了位置，testid 不能跟着变
    expect(html).toContain('data-testid="settings-reduced-motion"');
  });
});
