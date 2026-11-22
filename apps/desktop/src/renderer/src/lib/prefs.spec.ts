import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UI_PREFS,
  loadPrefs,
  parsePrefs,
  parseState,
  savePrefs,
  saveTheme,
  uiPrefsBridge,
  type UiPrefsBridge,
  type UiPrefsState,
} from "./prefs.js";

const state: UiPrefsState = { prefs: { ...DEFAULT_UI_PREFS, closeToTray: false }, autostart: true };

function bridge(load: unknown, save: unknown): UiPrefsBridge {
  return {
    loadUiPrefs: async () => load,
    saveUiPrefs: async () => save,
  };
}

describe("归一化主进程给回来的偏好", () => {
  it("缺字段用默认值，类型不对的逐项退回（不要整块当默认）", () => {
    expect(parsePrefs(undefined)).toEqual(DEFAULT_UI_PREFS);
    expect(parsePrefs({ closeToTray: false, launchAtLogin: "yes", theme: "purple" })).toEqual({
      ...DEFAULT_UI_PREFS,
      closeToTray: false,
    });
  });

  it("主题三态都保留：system 不再被归一化成浅色", () => {
    expect(parsePrefs({ theme: "system" }).theme).toBe("system");
    expect(parsePrefs({ theme: "light" }).theme).toBe("light");
    expect(parsePrefs({ theme: "dark" }).theme).toBe("dark");
    // 不认识的仍退默认——默认现在是跟随系统，不是浅色
    expect(parsePrefs({ theme: "auto" }).theme).toBe("system");
  });

  it("autostart 只认真正的 true：字符串/1 都不算", () => {
    expect(parseState({ prefs: {}, autostart: "true" }).autostart).toBe(false);
    expect(parseState({ autostart: true }).autostart).toBe(true);
    expect(parseState(null).autostart).toBe(false);
  });
});

describe("读写", () => {
  it("读到什么就归一化成什么", async () => {
    const loaded = await loadPrefs(bridge({ prefs: { rememberWindow: false, theme: "dark" }, autostart: true }, null));
    expect(loaded.prefs).toEqual({ ...DEFAULT_UI_PREFS, rememberWindow: false, theme: "dark" });
    expect(loaded.autostart).toBe(true);
  });

  it("保存成功时采用主进程重读后的状态，而不是本地推断", async () => {
    const result = await savePrefs(bridge(null, { ok: true, error: null, prefs: { theme: "dark" }, autostart: false }), { theme: "dark" }, state);
    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.state.prefs.theme).toBe("dark");
  });

  it("主进程回了错（比如系统拒绝开机自启）：ok 为假，原因原样带出来", async () => {
    const result = await savePrefs(
      bridge(null, { ok: false, error: "系统没有接受开机自启设置：拒绝访问", prefs: {}, autostart: false }),
      { launchAtLogin: true },
      state,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("拒绝访问");
    // 状态用回包里的：开关得退回系统实际的样子
    expect(result.state.autostart).toBe(false);
  });

  it("回包不像话（旧外壳）时保留原状态并报错，不把界面清成默认值", async () => {
    const result = await savePrefs(bridge(null, "ok"), { closeToTray: false }, state);
    expect(result).toEqual({ ok: false, state, error: "设置没有保存成功，请再试一次" });
  });

  it("通道本身抛异常（IPC 挂了）也不抛给调用方", async () => {
    const failing: UiPrefsBridge = {
      loadUiPrefs: async () => null,
      saveUiPrefs: async () => {
        throw new Error("通道被拒");
      },
    };
    const result = await savePrefs(failing, { rememberWindow: false }, state);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("通道被拒");
  });
});

describe("从 window.hibot 取桥", () => {
  it("方法齐全才认，缺一个就 null（旧外壳）", () => {
    expect(uiPrefsBridge({ hibot: { loadUiPrefs: () => {}, saveUiPrefs: () => {} } })).not.toBeNull();
    expect(uiPrefsBridge({ hibot: { loadUiPrefs: () => {} } })).toBeNull();
    expect(uiPrefsBridge({})).toBeNull();
    expect(uiPrefsBridge(undefined)).toBeNull();
  });

  it("取到的桥就是 window 上那个对象，调用落到同一个 saveUiPrefs", async () => {
    const saveUiPrefs = vi.fn(async () => ({ ok: true }));
    const found = uiPrefsBridge({ hibot: { loadUiPrefs: async () => null, saveUiPrefs } });
    await found?.saveUiPrefs({ theme: "dark" });
    expect(saveUiPrefs).toHaveBeenCalledWith({ theme: "dark" });
  });
});

describe("主题同步给主进程", () => {
  it("写的是用户态 mode：跟随系统就写 system，不是解析后的 light/dark", async () => {
    const saveUiPrefs = vi.fn(() => Promise.reject(new Error("磁盘满了")));
    saveTheme({ loadUiPrefs: async () => null, saveUiPrefs }, "system");
    expect(saveUiPrefs).toHaveBeenCalledWith({ theme: "system" });
    // 等一个微任务：拒绝已经被 catch 掉，不会变成未处理拒绝
    await Promise.resolve();
  });

  it("只写 theme 一个键，显式浅/深也原样写 mode", async () => {
    const saveUiPrefs = vi.fn(async () => ({ ok: true }));
    saveTheme({ loadUiPrefs: async () => null, saveUiPrefs }, "dark");
    expect(saveUiPrefs).toHaveBeenCalledWith({ theme: "dark" });
    await Promise.resolve();
  });

  it("没有桥时安静跳过", () => {
    expect(() => saveTheme(null, "system")).not.toThrow();
  });
});
