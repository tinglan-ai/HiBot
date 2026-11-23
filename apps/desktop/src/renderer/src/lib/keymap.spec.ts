import { afterEach, describe, expect, it, vi } from "vitest";
import { parseShortcut } from "./keys.js";
import {
  KEY_COMMANDS,
  KEY_GROUPS,
  KEYMAP_STORAGE_KEY,
  NO_OVERRIDES,
  applyOverride,
  defaultShortcutText,
  describeConflict,
  detectConflicts,
  findConflict,
  getOverrides,
  readOverrides,
  resetAllOverrides,
  resolveShortcuts,
  setOverride,
  shortcutFromEvent,
  shortcutText,
  subscribeOverrides,
  syncKeymapFromStorage,
  writeOverrides,
  type KeyOverrides,
  type KeyStore,
} from "./keymap.js";

/**
 * 快捷键注册表的行为。
 *
 * 环境没有 DOM（仓库不引 jsdom），所以存储用最小假实现：被测的是"什么算合法"
 * "冲突了写不写""坏值退到哪"，而不是浏览器真的把键帽画成什么样。
 * 真机上"改了键之后旧键还灵不灵"由 e2e/keymap-custom.spec.ts 验收。
 */
interface FakeStore extends KeyStore {
  data: Map<string, string>;
  throwOnRead: boolean;
  throwOnWrite: boolean;
}

function makeStore(initial: Record<string, string> = {}): FakeStore {
  const data = new Map(Object.entries(initial));
  const store: FakeStore = {
    data,
    throwOnRead: false,
    throwOnWrite: false,
    getItem(key) {
      if (store.throwOnRead) throw new Error("storage disabled");
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      if (store.throwOnWrite) throw new Error("quota exceeded");
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
  return store;
}

/** 把 "Alt+," 这类写法折成覆盖表，省得每条用例都写一遍 setOverride */
function overridesOf(entries: Record<string, string>): KeyOverrides {
  let result: KeyOverrides = NO_OVERRIDES;
  for (const [commandId, text] of Object.entries(entries)) {
    const shortcut = parseShortcut(text);
    if (shortcut === null) throw new Error(`用例里写错了键：${text}`);
    const applied = setOverride(result, commandId, shortcut);
    if (!applied.ok) throw new Error(`用例里造出了冲突：${commandId} = ${text}`);
    result = applied.overrides;
  }
  return result;
}

describe("KEY_COMMANDS", () => {
  it("每条默认键都能解析，id 不重复（id 是对外的契约，重复等于两条命令抢一份覆盖）", () => {
    const ids = KEY_COMMANDS.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const command of KEY_COMMANDS) {
      expect(parseShortcut(command.defaultShortcut), `${command.id}：${command.defaultShortcut}`).not.toBeNull();
    }
  });

  it("默认值之间没有冲突：想改之前不该先给用户看一堆红字", () => {
    expect(detectConflicts(NO_OVERRIDES)).toEqual([]);
  });

  it("App 里那两个固定键与外壳接管的开新窗口都登记在里面但不可改，且写明了原因", () => {
    const fixed = KEY_COMMANDS.filter((command) => !command.customizable);
    expect(fixed.map((command) => command.id).toSorted()).toEqual(
      ["new-window", "open-keymap", "scroll-to-end", "scroll-to-start"].toSorted(),
    );
    for (const command of fixed) {
      // 只说"不能改"而不说为什么，用户会以为是坏了
      expect(command.fixedReason, command.id).toBeTruthy();
    }
  });

  it("Ctrl+Shift+N 登记在册（外壳接管），明确不可改并说清为什么", () => {
    const command = KEY_COMMANDS.find((item) => item.id === "new-window");
    expect(command?.defaultShortcut).toBe("Ctrl+Shift+N");
    expect(command?.group).toBe("global");
    expect(command?.customizable).toBe(false);
    expect(command?.fixedReason).toContain("preload");

    // 展示文案跟着平台走，和速查表其它行同一条路
    expect(shortcutText(NO_OVERRIDES, "new-window", "other")).toBe("Ctrl+Shift+N");
    expect(shortcutText(NO_OVERRIDES, "new-window", "mac")).toBe("⌘⇧N");

    // 不可改：绕过界面直接调也写不进去（不然会变成"注册表说不可改、存储里却有覆盖"）
    const altW = parseShortcut("Alt+W");
    expect(altW).not.toBeNull();
    if (altW === null) return;
    expect(setOverride(NO_OVERRIDES, "new-window", altW)).toEqual({ ok: false, reason: "locked" });
  });

  it("M2 出口标准第 4 条：注册表里 ≥25 条，且每条都真有一个能解析的键", () => {
    // 这是验收口径本身，不是凑数：速查表只列真的能按的键，所以"表里有几条"等于"有几条能按"
    expect(KEY_COMMANDS.length).toBeGreaterThanOrEqual(25);
    const resolved = resolveShortcuts(NO_OVERRIDES);
    for (const command of KEY_COMMANDS) {
      expect(resolved[command.id], command.id).not.toBeNull();
    }
  });

  it("四组都有命令：一组只有标题、下面什么都没有，比少一组更让人困惑", () => {
    for (const group of KEY_GROUPS) {
      expect(KEY_COMMANDS.filter((command) => command.group === group.id).length, group.id).toBeGreaterThan(0);
    }
  });

  it("默认键不踩外壳（Electron 默认菜单）的加速键：那些键在渲染器之前就被吃掉了", () => {
    /*
     * 外壳没有设自己的应用菜单，于是挂着 Electron 的默认菜单（File/Edit/View/Window）。
     * View 一栏自带 Reload / Zoom In / Zoom Out / Actual Size / Full Screen / DevTools 的加速键，
     * Window 一栏自带 Close / Minimize。原生加速键抢在渲染器之前，注册表里写它们的结果是
     * "按下去原生动作生效、我们这条命令一次都没跑"，而且改键也救不回来。
     * 这条守卫钉住"别再往这些键上绑命令"——字号三连因此用的是 Ctrl+Alt + 同样那三颗。
     */
    const reserved = ["Ctrl+0", "Ctrl+-", "Ctrl+=", "Ctrl+Shift+R", "Ctrl+R", "Ctrl+W", "Ctrl+M", "Ctrl+Shift+I", "F11"]
      .map((text) => ({ text, shortcut: parseShortcut(text) }))
      .filter((item) => item.shortcut !== null);
    for (const command of KEY_COMMANDS) {
      const own = parseShortcut(command.defaultShortcut);
      expect(own, command.id).not.toBeNull();
      if (own === null) continue;
      for (const item of reserved) {
        const other = item.shortcut;
        if (other === null) continue;
        const same =
          own.key === other.key && own.ctrl === other.ctrl && own.alt === other.alt && own.shift === other.shift;
        expect(same, `${command.id}：${command.defaultShortcut} 与外壳的 ${item.text} 撞了`).toBe(false);
      }
    }
  });

  it("停止生成是 Esc：可改，但录制器录不进裸 Esc——回到它要走「恢复默认」", () => {
    const command = KEY_COMMANDS.find((item) => item.id === "stop-generation");
    expect(command?.defaultShortcut).toBe("Esc");
    // 不做成不可改：想把它挪到别的组合上是合理诉求，改掉之后这一行的「恢复默认」负责回到 Esc
    expect(command?.customizable).toBe(true);
    expect(parseShortcut("Esc")).toEqual({ key: "escape", ctrl: false, alt: false, shift: false });
    expect(
      shortcutFromEvent({ key: "Escape", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }),
    ).toEqual({ ok: false, reason: "needs-modifier" });
  });

  it("命令 id 与命令面板的动作 id 对得上（两处说的是一件事）", () => {
    for (const id of ["new-session", "open-tasks", "open-approvals", "open-settings", "open-keymap", "toggle-theme"]) {
      expect(KEY_COMMANDS.some((command) => command.id === id), id).toBe(true);
    }
  });
});

describe("resolveShortcuts", () => {
  it("没有覆盖时就是默认值", () => {
    const resolved = resolveShortcuts(NO_OVERRIDES);
    expect(resolved["open-settings"]).toEqual(parseShortcut("Ctrl+,"));
    expect(resolved["open-palette"]).toEqual(parseShortcut("Ctrl+K"));
    expect(resolved["new-session"]).toEqual(parseShortcut("Ctrl+N"));
    // 四个直达键各自独立，不能被合并成一条
    for (const id of ["open-sessions", "open-tasks", "open-approvals", "open-settings-direct"]) {
      expect(resolved[id], id).not.toBeNull();
    }
  });

  it("覆盖生效，且不影响其它命令", () => {
    const overrides = overridesOf({ "open-settings": "Alt+," });
    const resolved = resolveShortcuts(overrides);
    expect(resolved["open-settings"]).toEqual(parseShortcut("Alt+,"));
    expect(resolved["open-palette"]).toEqual(parseShortcut("Ctrl+K"));
  });

  it("坏值退回默认而不是让这条命令失效（一条坏配置不该废掉全部键）", () => {
    // 绕过 setOverride 直接塞进去：模拟手改过的 localStorage
    const broken: KeyOverrides = { "open-settings": "Ctrl+Foo", "new-session": "" };
    const resolved = resolveShortcuts(broken);
    expect(resolved["open-settings"]).toEqual(parseShortcut("Ctrl+,"));
    expect(resolved["new-session"]).toEqual(parseShortcut("Ctrl+N"));
  });

  it("不可改的命令无视覆盖值（手改存储也不能让 App 的固定键漂走）", () => {
    const resolved = resolveShortcuts({ "open-keymap": "Alt+F9" });
    expect(resolved["open-keymap"]).toEqual(parseShortcut("Ctrl+/"));
  });
});

describe("显示写法", () => {
  it("Windows 是 Ctrl+K，Mac 是 ⌘K：同一份表两种写法", () => {
    expect(shortcutText(NO_OVERRIDES, "open-palette", "other")).toBe("Ctrl+K");
    expect(shortcutText(NO_OVERRIDES, "open-palette", "mac")).toBe("⌘K");
    // 逗号键不能被当成分隔符吃掉
    expect(shortcutText(NO_OVERRIDES, "open-settings", "other")).toBe("Ctrl+,");
  });

  it("改了键之后显示的也是新键", () => {
    const overrides = overridesOf({ "open-settings": "Alt+," });
    expect(shortcutText(overrides, "open-settings", "other")).toBe("Alt+,");
    expect(shortcutText(overrides, "open-settings", "mac")).toBe("⌥,");
  });

  it("不认识的命令返回 null，而不是编一个键出来", () => {
    expect(shortcutText(NO_OVERRIDES, "no-such-command", "other")).toBeNull();
    expect(defaultShortcutText("no-such-command", "other")).toBeNull();
    expect(defaultShortcutText("open-settings", "other")).toBe("Ctrl+,");
  });
});

describe("冲突检测", () => {
  it("同一物理键被两条命令占用就被认出来", () => {
    const conflict = findConflict(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+K"));
    expect(conflict).not.toBeNull();
    expect(conflict?.otherId).toBe("open-palette");
    expect(conflict?.commandId).toBe("open-settings");
  });

  it("不可改的键也算被占用（Ctrl+/ 不能让给别的命令）", () => {
    expect(findConflict(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+/"))?.otherId).toBe("open-keymap");
    expect(findConflict(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+Home"))?.otherId).toBe("scroll-to-start");
  });

  it("改自己原来占的键不算冲突", () => {
    expect(findConflict(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+,"))).toBeNull();
  });

  it("修饰键要全等：Ctrl+Shift+K 不是 Ctrl+K", () => {
    expect(findConflict(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+Shift+K"))).toBeNull();
  });

  it("整表冲突对：手改出两条一样的键也能被查出来（注册表顺序靠前的是先占者）", () => {
    const duplicated: KeyOverrides = { "open-settings": "Ctrl+N" };
    const conflicts = detectConflicts(duplicated);
    expect(conflicts).toHaveLength(1);
    // commandId 是注册表里靠前的那条（先占者），otherId 是后来抢的那条
    expect(conflicts[0]?.commandId).toBe("open-settings");
    expect(conflicts[0]?.otherId).toBe("new-session");
  });

  it("冲突文案说清被谁占了、是哪个键", () => {
    const conflict = findConflict(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+K"));
    const text = describeConflict(conflict!, "other");
    expect(text).toContain("Ctrl+K");
    expect(text).toContain("打开命令面板");
    // Mac 上文案里的键也跟着变成符号写法
    expect(describeConflict(conflict!, "mac")).toContain("⌘K");
  });
});

describe("setOverride", () => {
  it("没冲突就写进去，并给出新的（不可变的）覆盖表", () => {
    const before: KeyOverrides = NO_OVERRIDES;
    const result = setOverride(before, "open-settings", parseShortcut("Alt+,"));
    expect(result.ok).toBe(true);
    expect(result.ok && result.overrides["open-settings"]).toBe("Alt+,");
    // 原对象没被改：React 的 useSyncExternalStore 靠引用变化判断要不要重渲染
    expect(before).toEqual({});
  });

  it("冲突就拒绝，并把冲突对象带回来（后注册者失败）", () => {
    const result = setOverride(NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+K"));
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe("conflict");
    expect(result.ok === false && result.reason === "conflict" ? result.conflict.otherId : "").toBe("open-palette");
  });

  it("不可改的命令与不存在的命令都拒绝（locked）", () => {
    expect(setOverride(NO_OVERRIDES, "open-keymap", parseShortcut("Alt+F9"))).toMatchObject({
      ok: false,
      reason: "locked",
    });
    expect(setOverride(NO_OVERRIDES, "no-such-command", parseShortcut("Alt+F9"))).toMatchObject({
      ok: false,
      reason: "locked",
    });
  });

  it("改回默认值等于没有覆盖：不留下与默认相同的残留", () => {
    const changed = overridesOf({ "open-settings": "Alt+," });
    const back = setOverride(changed, "open-settings", parseShortcut("Ctrl+,"));
    expect(back.ok).toBe(true);
    expect(back.ok && back.overrides).toEqual({});
  });

  it("传 null 恢复默认", () => {
    const changed = overridesOf({ "open-settings": "Alt+," });
    const cleared = setOverride(changed, "open-settings", null);
    expect(cleared.ok && cleared.overrides).toEqual({});
  });

  it("把 A 从 Ctrl+N 改成 Ctrl+K 时，A 原来占的键不算冲突", () => {
    // 前提：Ctrl+K 得先空出来，否则它本来就属于命令面板
    const freed = overridesOf({ "open-palette": "Alt+P" });
    const moved = setOverride(freed, "open-settings", parseShortcut("Ctrl+Shift+K"));
    expect(moved.ok).toBe(true);
    // 换个确实没人占的键之后，再把自己改成原来那个键也要能过
    const back = setOverride(moved.ok ? moved.overrides : NO_OVERRIDES, "open-settings", parseShortcut("Ctrl+K"));
    expect(back.ok).toBe(true);
  });

  it("平台差异：Mac 上的 Meta 与 Ctrl 是同一个主修饰键，写法统一存 Ctrl", () => {
    const result = setOverride(NO_OVERRIDES, "open-settings", parseShortcut("Meta+J"));
    expect(result.ok && result.overrides["open-settings"]).toBe("Ctrl+J");
    // 存成 Ctrl+J 之后与 Mac 上按 ⌘J 是同一条：换台机器打开还是同一个键
    expect(shortcutText(result.ok ? result.overrides : NO_OVERRIDES, "open-settings", "mac")).toBe("⌘J");
  });
});

describe("readOverrides / writeOverrides", () => {
  it("空存储就是没有覆盖", () => {
    expect(readOverrides(makeStore())).toEqual({});
    expect(readOverrides(null)).toEqual({});
  });

  it("坏 JSON 退化成默认，不抛错", () => {
    const store = makeStore({ [KEYMAP_STORAGE_KEY]: "{不是 JSON" });
    expect(readOverrides(store)).toEqual({});
    const array = makeStore({ [KEYMAP_STORAGE_KEY]: '["Ctrl+K"]' });
    expect(readOverrides(array)).toEqual({});
  });

  it("存储抛错时界面照常（读到默认）", () => {
    const store = makeStore();
    store.throwOnRead = true;
    expect(readOverrides(store)).toEqual({});
  });

  it("只留认得、能解析、不撞车的条目", () => {
    const store = makeStore({
      [KEYMAP_STORAGE_KEY]: JSON.stringify({
        "open-settings": "Alt+,",
        "no-such-command": "Alt+F9",
        "new-session": "Ctrl+Foo",
        "open-keymap": "Alt+F9",
        "open-palette": "Alt+,",
      }),
    });
    // open-settings 与 open-palette 抢同一个键：注册表顺序靠前的 open-palette 先到先得
    expect(readOverrides(store)).toEqual({ "open-palette": "Alt+," });
  });

  it("写进去能原样读回来；写空表就删键（不让存储里留一条「没有自定义」）", () => {
    const store = makeStore();
    const changed = overridesOf({ "open-settings": "Alt+," });
    writeOverrides(store, changed);
    expect(JSON.parse(store.data.get(KEYMAP_STORAGE_KEY) ?? "{}")).toEqual({ "open-settings": "Alt+," });
    expect(readOverrides(store)).toEqual(changed);

    writeOverrides(store, NO_OVERRIDES);
    expect(store.data.has(KEYMAP_STORAGE_KEY)).toBe(false);
  });

  it("写不进去也不抛（隐私模式/配额满）", () => {
    const store = makeStore();
    store.throwOnWrite = true;
    expect(() => writeOverrides(store, overridesOf({ "open-settings": "Alt+," }))).not.toThrow();
  });
});

describe("shortcutFromEvent（录制新键）", () => {
  const base = { key: "k", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };

  it("Ctrl / Meta 都折成 Ctrl，字母给大写", () => {
    expect(shortcutFromEvent({ ...base, ctrlKey: true })).toEqual({ ok: true, text: "Ctrl+K" });
    // Mac 上按的是 ⌘，存进去必须是 Ctrl（换台机器打开还是同一个键）
    expect(shortcutFromEvent({ ...base, metaKey: true })).toEqual({ ok: true, text: "Ctrl+K" });
  });

  it("只有 Alt 也能当快捷键（Alt+, 就该是能用的）", () => {
    expect(shortcutFromEvent({ ...base, key: ",", altKey: true })).toEqual({ ok: true, text: "Alt+," });
  });

  it("修饰键组合按固定顺序写，Shift 在最后", () => {
    expect(shortcutFromEvent({ ...base, ctrlKey: true, shiftKey: true })).toEqual({ ok: true, text: "Ctrl+Shift+K" });
  });

  it("只按了修饰键：等真正的键，不报错也不退出录制", () => {
    for (const key of ["Control", "Meta", "Alt", "Shift"]) {
      expect(shortcutFromEvent({ ...base, key, ctrlKey: true }), key).toEqual({ ok: false, reason: "wait" });
    }
  });

  it("裸按字母不算：那种键在输入框外会抢走打字", () => {
    expect(shortcutFromEvent(base)).toEqual({ ok: false, reason: "needs-modifier" });
    expect(shortcutFromEvent({ ...base, shiftKey: true })).toEqual({ ok: false, reason: "needs-modifier" });
  });

  it("空格与特殊键写成解析器认得的名字", () => {
    expect(shortcutFromEvent({ ...base, key: " ", ctrlKey: true })).toEqual({ ok: true, text: "Ctrl+Space" });
    expect(shortcutFromEvent({ ...base, key: "ArrowUp", altKey: true })).toEqual({ ok: true, text: "Alt+ArrowUp" });
  });

  it("加号写不进写法里（它是分隔符），当场说不行而不是存个静默失效的键", () => {
    expect(shortcutFromEvent({ ...base, key: "+", ctrlKey: true })).toEqual({ ok: false, reason: "unsupported" });
  });
});

describe("模块级状态（界面读的那一份）", () => {
  afterEach(() => {
    resetAllOverrides();
  });

  it("applyOverride 生效后 getOverrides 立刻能读到", () => {
    expect(getOverrides()).toEqual({});
    expect(applyOverride("open-settings", parseShortcut("Alt+,")).ok).toBe(true);
    expect(getOverrides()).toEqual({ "open-settings": "Alt+," });
  });

  it("冲突时不改状态：界面上那个键仍然保持原样", () => {
    applyOverride("open-settings", parseShortcut("Alt+,"));
    expect(applyOverride("new-session", parseShortcut("Alt+,")).ok).toBe(false);
    expect(getOverrides()).toEqual({ "open-settings": "Alt+," });
  });

  it("resetAllOverrides 一次清空（「全部恢复默认」按钮用的就是它）", () => {
    applyOverride("open-settings", parseShortcut("Alt+,"));
    applyOverride("new-session", parseShortcut("Alt+N"));
    expect(Object.keys(getOverrides())).toHaveLength(2);
    resetAllOverrides();
    expect(getOverrides()).toEqual({});
  });
});

describe("跨窗口：别的窗口改了键", () => {
  afterEach(() => {
    resetAllOverrides();
  });

  it("storage 事件到达后状态换成新值，订阅者被通知一次", () => {
    // 事件只在**别的窗口**改动时触发，所以这里拿一份"别的窗口写好的"存储
    const store = makeStore({ [KEYMAP_STORAGE_KEY]: JSON.stringify({ "open-settings": "Alt+," }) });
    const listener = vi.fn();
    const stop = subscribeOverrides(listener);

    syncKeymapFromStorage(store, { key: KEYMAP_STORAGE_KEY });

    expect(getOverrides()).toEqual({ "open-settings": "Alt+," });
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });

  it("别的键变化不理会：状态不动，也不通知", () => {
    const store = makeStore({ "hibot.theme": "dark" });
    const listener = vi.fn();
    const stop = subscribeOverrides(listener);

    syncKeymapFromStorage(store, { key: "hibot.theme" });

    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  it("key 为 null（存储被清空）也重新读一遍：等于全部恢复默认", () => {
    expect(applyOverride("open-settings", parseShortcut("Alt+,")).ok).toBe(true);
    syncKeymapFromStorage(makeStore(), { key: null });
    expect(getOverrides()).toEqual({});
  });

  it("退订之后不再被通知（订阅器不许泄漏）", () => {
    const listener = vi.fn();
    const stop = subscribeOverrides(listener);
    stop();

    syncKeymapFromStorage(makeStore(), { key: KEYMAP_STORAGE_KEY });
    expect(listener).not.toHaveBeenCalled();
  });
});

