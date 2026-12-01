/**
 * 主题与主题色（M2-HIB-101/102）。
 *
 * 一个用户会看到的界面主题，牵涉三件事：偏好存哪、系统深色偏好怎么算、<html> 上打什么属性。
 * 三件事都收在这个文件里，别处只读不写——设置面板是唯一的写入方，将来的命令面板/Tab 键
 * 切换也直接调 setTheme，不必各自再实现一遍"读 localStorage 再改属性"。
 *
 * 不依赖 React：首帧要在 createRoot 之前就落到 <html>（见 main.tsx），
 * 那时候还没有组件树可挂。响应式那层用极简订阅，React 侧用 useSyncExternalStore 接。
 */

/** 存储键。名字带模块前缀：以后再见 `hibot.theme` 能直接认出是谁写的 */
export const THEME_STORAGE_KEY = "hibot.theme";
export const ACCENT_STORAGE_KEY = "hibot.accent";
export const MESSAGE_LAYOUT_STORAGE_KEY = "hibot.message-layout";

export type MessageLayout = "bubble" | "flat";

export const MESSAGE_LAYOUTS: readonly { id: MessageLayout; label: string }[] = [
  { id: "bubble", label: "气泡" },
  { id: "flat", label: "扁平" },
];

export type ThemeMode = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

/**
 * 8 个主题色。
 *
 * id 与 CSS 的 `[data-accent="…"]` 一一对应（见 styles/00-tokens.css），
 * 加一个色必须两处一起加，否则界面上会有个点了没反应的小圆点。
 */
export type AccentId =
  | "violet"
  | "blue"
  | "teal"
  | "green"
  | "amber"
  | "orange"
  | "rose"
  | "graphite";

/** 持久化的那部分（用户的选择）。默认值同时是"坏值退到哪"的答案 */
export interface ThemeChoice {
  mode: ThemeMode;
  accent: AccentId;
}

/** 界面要用的完整状态：多一个"现在到底是浅还是深"，由 mode + 系统偏好算出来 */
export interface ThemeState extends ThemeChoice {
  resolved: ResolvedTheme;
}

export const DEFAULT_THEME: ThemeChoice = { mode: "system", accent: "violet" };

/** 面板里的顺序与文案。色名写在这里而不是 CSS 里：读屏和 title 用的是它 */
export const THEME_MODES: readonly { id: ThemeMode; label: string }[] = [
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
  { id: "system", label: "跟随系统" },
];

export const THEME_ACCENTS: readonly { id: AccentId; label: string }[] = [
  { id: "violet", label: "暖紫" },
  { id: "blue", label: "靛蓝" },
  { id: "teal", label: "青碧" },
  { id: "green", label: "松绿" },
  { id: "amber", label: "琥珀" },
  { id: "orange", label: "赤陶" },
  { id: "rose", label: "玫瑰" },
  { id: "graphite", label: "石墨" },
];

const MODE_IDS: readonly string[] = THEME_MODES.map((m) => m.id);
const ACCENT_IDS: readonly string[] = THEME_ACCENTS.map((a) => a.id);

/**
 * 只取用到的那几个方法：单测传假实现，不必引 jsdom。
 * 内容格式与 localStorage 一致，但这里不当它一定可用——见 readKey。
 */
export interface ThemeStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** <html> 上真正被改的两个地方：属性与内联 color-scheme */
export interface ThemeDocument {
  documentElement: {
    setAttribute(name: string, value: string): void;
    style: { setProperty(name: string, value: string): void };
  };
}

/**
 * `storage` 事件源的可用子集。
 *
 * 多窗口（ADR-0012）之后，偏好改在一扇窗里、另一扇要立刻跟上。浏览器给的通道就是
 * storage 事件：它**只在别的窗口改动时触发**，同一个窗口写 localStorage 不会惊动自己，
 * 正好是"跨窗口同步"要的那半，不需要额外记"这条是不是我写的"。
 */
export interface StorageEventSource {
  addEventListener(type: "storage", listener: (event: { readonly key: string | null }) => void): void;
  removeEventListener(type: "storage", listener: (event: { readonly key: string | null }) => void): void;
}

/** `matchMedia("(prefers-color-scheme: dark)")` 的可用子集 */
export interface SystemThemeMedia {
  readonly matches: boolean;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
}

export interface ThemeEnv {
  store: ThemeStore | null;
  document: ThemeDocument;
  /** null = 这个环境没有 matchMedia（老内核、单测），一律当浅色 */
  media: SystemThemeMedia | null;
  /** 不传 = 这个环境没有别的窗口（单测）：跨窗口同步静默不生效，其余行为不变 */
  events?: StorageEventSource | null;
}

function readKey(store: ThemeStore | null, key: string): string | null {
  if (store === null) return null;
  try {
    return store.getItem(key);
  } catch {
    // 隐私模式/存储被禁时 getItem 会抛。主题偏好不值得让整个界面起不来，
    // 这一点和 lib/motion.ts 的取法保持一致。
    return null;
  }
}

function isThemeMode(value: string | null): value is ThemeMode {
  return value !== null && MODE_IDS.includes(value);
}

function isAccentId(value: string | null): value is AccentId {
  return value !== null && ACCENT_IDS.includes(value);
}

/**
 * 读偏好。
 *
 * 存的都是纯字符串（"dark" / "blue"），不是 JSON：这类偏好只有一两个词，
 * 序列化只是给自己加一个可能解析失败的地方。所以读到任何不认识的东西
 * （旧版本残留、手写的 `{"mode":"dark"}`、被别的程序写坏的值）一律当默认，
 * 而不是猜它想说什么。
 */
export function readTheme(store: ThemeStore | null): ThemeChoice {
  const mode = readKey(store, THEME_STORAGE_KEY);
  const accent = readKey(store, ACCENT_STORAGE_KEY);
  return {
    mode: isThemeMode(mode) ? mode : DEFAULT_THEME.mode,
    accent: isAccentId(accent) ? accent : DEFAULT_THEME.accent,
  };
}

/**
 * 写偏好。只动 patch 里出现的键。
 *
 * "跟随系统"等于没有偏好，所以删键而不是存一个 "system"：不留下无意义的残留，
 * 也让"这个键存在"始终等价于"用户明确选过浅色或深色"。
 */
export function writeTheme(store: ThemeStore | null, patch: Partial<ThemeChoice>): void {
  if (store === null) return;
  try {
    if (patch.mode !== undefined) {
      if (patch.mode === "system") store.removeItem(THEME_STORAGE_KEY);
      else store.setItem(THEME_STORAGE_KEY, patch.mode);
    }
    if (patch.accent !== undefined) {
      if (patch.accent === DEFAULT_THEME.accent) store.removeItem(ACCENT_STORAGE_KEY);
      else store.setItem(ACCENT_STORAGE_KEY, patch.accent);
    }
  } catch {
    // 写不进去只是这次不生效，界面照常
  }
}

/** "跟随系统"要一个答案，其余两态直接就是答案 */
export function resolveTheme(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === "system") return systemPrefersDark ? "dark" : "light";
  return mode;
}

/**
 * 把结论落到 <html>。
 *
 * 同时写内联 color-scheme：滚动条、原生勾选框、日期选择器这些由浏览器画的东西
 * 只看这个声明，不看我们的 data-theme。只改 data-theme 的话，暗色下滚动条还是白的。
 */
export function applyTheme(document: ThemeDocument, resolved: ResolvedTheme, accent: AccentId): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", resolved);
  root.setAttribute("data-accent", accent);
  root.style.setProperty("color-scheme", resolved);
}

// ---------- 极简 store ----------
// 模块级单例：主题是全局唯一的，做成工厂只是把测试成本推给调用方。

const listeners = new Set<() => void>();
let state: ThemeState = { ...DEFAULT_THEME, resolved: "light" };
let env: ThemeEnv | null = null;

function emit(): void {
  // 直接遍历 Set：订阅者在回调里退订时，迭代器会跳过已删除项，不会漏一个也不会重复。
  for (const listener of listeners) listener();
}

/** 系统是否是深色。没有 matchMedia 的环境一律当浅色 */
function isSystemDark(): boolean {
  return env?.media?.matches ?? false;
}

function applyState(): void {
  if (env === null) return;
  applyTheme(env.document, state.resolved, state.accent);
}

function onSystemChange(): void {
  // 只有"跟随"才吃系统偏好：用户手选了浅色，系统切成深色不该把界面抢走
  if (state.mode !== "system") return;
  const resolved = resolveTheme(state.mode, isSystemDark());
  if (resolved === state.resolved) return;
  state = { ...state, resolved };
  applyState();
  emit();
}

/**
 * 别的窗口改了主题 → 本窗口跟上。
 *
 * 只有"别的窗口"会走到这里（storage 事件不会发回写入方自己），所以不必判断来源。
 * key 为 null = 整个存储被清空，同样重新读一遍（退回默认）。
 * 值没变就直接返回：两条键里只改了一条时，另一条也会重新读出来，
 * 而"同值再通知一次"会让订阅者白重渲染。
 */
function onStorageChange(event: { readonly key: string | null }): void {
  if (env === null) return;
  if (event.key !== null && event.key !== THEME_STORAGE_KEY && event.key !== ACCENT_STORAGE_KEY) return;
  const choice = readTheme(env.store);
  if (choice.mode === state.mode && choice.accent === state.accent) return;
  state = { ...choice, resolved: resolveTheme(choice.mode, isSystemDark()) };
  applyState();
  emit();
}

/**
 * 启动时调用一次：读偏好、落到 <html>、挂系统偏好的监听。
 *
 * 必须在 createRoot 之前（main.tsx）：晚一帧就是"用户已经看见浅色界面，
 * 然后它才跳成深色"，比没做这个功能还难看。
 */
const layoutListeners = new Set<() => void>();
let messageLayout: MessageLayout = "bubble";

export function readMessageLayout(store: ThemeStore | null): MessageLayout {
  return readKey(store, MESSAGE_LAYOUT_STORAGE_KEY) === "flat" ? "flat" : "bubble";
}

export function applyMessageLayout(doc: ThemeDocument, layout: MessageLayout): void {
  doc.documentElement.setAttribute("data-message-layout", layout);
}

export function getMessageLayout(): MessageLayout {
  return messageLayout;
}

export function setMessageLayout(next: MessageLayout): void {
  if (next === messageLayout) return;
  messageLayout = next;
  if (env !== null) {
    try {
      if (next === "bubble") env.store?.removeItem(MESSAGE_LAYOUT_STORAGE_KEY);
      else env.store?.setItem(MESSAGE_LAYOUT_STORAGE_KEY, next);
    } catch {
      // 存储被禁时只保留当前会话态
    }
    applyMessageLayout(env.document, next);
  }
  for (const listener of layoutListeners) listener();
}

export function subscribeMessageLayout(listener: () => void): () => void {
  layoutListeners.add(listener);
  return () => layoutListeners.delete(listener);
}

export function initTheme(next: ThemeEnv = browserEnv()): void {
  // 同一进程里重复 init（HMR 重跑 main.tsx）不能挂出两份监听
  env?.media?.removeEventListener("change", onSystemChange);
  env?.events?.removeEventListener("storage", onStorageChange);
  env = next;
  const choice = readTheme(next.store);
  state = { ...choice, resolved: resolveTheme(choice.mode, next.media?.matches ?? false) };
  messageLayout = readMessageLayout(next.store);
  applyMessageLayout(next.document, messageLayout);
  applyState();
  next.media?.addEventListener("change", onSystemChange);
  next.events?.addEventListener("storage", onStorageChange);
}

/** 给 useSyncExternalStore 用：只有 setTheme/toggle/系统变化才会换对象 */
export function getTheme(): ThemeState {
  return state;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 改一个或两个字段。值没变时直接返回：点同一个色块不该让整棵树重渲染 */
export function setTheme(patch: Partial<ThemeChoice>): void {
  // init 之前没人能改主题；main.tsx 保证挂载前已 init，这里只是兜底
  if (env === null) return;
  const mode = patch.mode ?? state.mode;
  const accent = patch.accent ?? state.accent;
  if (mode === state.mode && accent === state.accent) return;
  writeTheme(env.store, patch);
  state = { mode, accent, resolved: resolveTheme(mode, isSystemDark()) };
  applyState();
  emit();
}

/**
 * 浅色 → 深色 → 跟随系统。
 *
 * 停在"跟随"时按眼前的实际样子翻，而不是机械地跳回浅色：系统本来就是深色的话，
 * 机械循环会让这一下点击看起来毫无反应。所以从"跟随"出发：看到深色就变浅色、
 * 看到浅色就变深色，永远不会点出一个"什么都没发生"的状态。
 */
export function toggleTheme(): void {
  if (state.mode === "system") {
    setTheme({ mode: state.resolved === "dark" ? "light" : "dark" });
    return;
  }
  setTheme({ mode: state.mode === "dark" ? "system" : "dark" });
}

function browserStore(): ThemeStore | null {
  try {
    return window.localStorage;
  } catch {
    // 存储被禁时连读属性都会抛，此时退化成"本次运行里记得，重启就忘"
    return null;
  }
}

function browserEnv(): ThemeEnv {
  return {
    store: browserStore(),
    document,
    media: window.matchMedia("(prefers-color-scheme: dark)"),
    // 另一扇窗口改了主题时通知我们（多窗口：ADR-0012）
    events: window,
  };
}
