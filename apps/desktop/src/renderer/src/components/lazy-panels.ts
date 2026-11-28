import { type ComponentProps, type ComponentType, type LazyExoticComponent, lazy } from "react";

/**
 * 非首屏面板的懒加载清单。
 *
 * 首屏只该有左栏、消息流、输入框与顶栏；设置、审批中心、任务中心、对话面板、
 * Bot 表单这些"点开才用"的东西各自成 chunk，不进首屏那一次解析。
 *
 * 单独放在一个文件里而不是散在 App.tsx：App 已经一千多行，而这份清单
 * 是"哪些算非首屏"的唯一答案，单元测试也直接对着它验懒加载边界。
 *
 * 每个面板只有一份动态 import：React.lazy 与点击时的预取共用它。
 * 分成两份写法的话浏览器会为同一个模块发两次请求，用户点完还要多等一次往返。
 *
 * ── 首次打开那 300ms 到底花在哪（2026-11 取证）──────────────────────────
 *
 * perf.spec 量到"首次打开双峰：35 次里 21 次落在 300-334ms"，重复打开却只要
 * 1.2-5.5ms。用 performance.mark 在"点击 / 模块求值完 / 面板进 DOM"三处打点，
 * headless 空载下账是这样的（三次采样的区间）：
 *
 *   点击 → 占位进 DOM        2.9-3.9ms  （同一帧就有，护栏是好的）
 *   点击 → 模块求值完        11-18ms    （chunk 读取+求值，这是真成本）
 *   模块求值完 → 面板进 DOM  30-40ms    ← 问题全在这一段，而主线程整段空闲
 *
 * 那 30-40ms 不是"在算什么"，是**React 对懒加载的那一轮重试还没被调度到**：
 * 这段里 rAF 只来 0-1 帧，面板插入的时刻总贴着下一帧（实测插入 47.1ms、
 * 下一帧 47.8ms；另一次插入 51.3ms、下一帧 52.2ms）。窗口不可见/被遮挡时
 * Chromium 的帧很稀——本机三帧的时间戳是 5.1 / 9.6 / 52.2ms，中间空了 42ms。
 * 环境一忙，同一段"等下一次调度"就变成 300ms。
 *
 * 复现与验证（e2e/panel-open.spec.ts 的分布用例，6 个 Electron 并行，
 * 每 5 次 reload 一次让 chunk 需要重新取）：
 *   改前：冷开 305-310ms（六个 worker 几乎一模一样），热开 4.6-11.4ms
 *   改后：冷开 9-15ms，进程内首次 42-71ms，热开 5.5-12ms，占位 1.2-5ms
 * 也就是说 300ms 与 chunk 的读取/求值无关（那一段只有 11-18ms），
 * 全是"到货之后等 React 重试"。
 *
 * 排掉的可能：
 * - 不是 chunk 求值慢：求值只有 11-18ms，且发生在帧与帧之间，不被帧卡住
 *   （frame 9.6ms、求值完成 15.4ms、下一帧 52.2ms）。
 * - 不是预取不够：预取只是提前发请求，命中与否不改变重试的时刻。
 * - flushSync 包住 show() 无效：重试用的 lane 不因为我们那次同步渲染而变。
 * - flushSync 包住到货后的那次 setState 更慢：它把被动 effect 和布局一起
 *   同步跑掉，实测 flushSync 里同步执行了 38ms（普通 setState 交给下一轮调度
 *   反而只要 1-3ms）。
 * - <React.Profiler> 在生产构建里是空操作（要 profiling 构建的 react-dom 才有
 *   onRender），所以这条路上拿不到渲染时长，只能靠打点 + CDP 计数判断。
 *
 * 于是挂载路径改成两步（见 App.tsx 的 openPanel 与 mountablePanel）：
 * 1. 点击 → show() 同步出占位（Suspense 老路，保留为兜底，也是同一帧护栏）；
 * 2. 模块到货 → 记住组件、换一次 state，挂载点直接渲染真组件。
 * 这样"首次打开"不再经过 lazy 的重试，与帧率/调度无关。
 */

/**
 * 包一层只为记一个打点：性能报告里"点击 → 模块求值完"这一段的口径就是它。
 * performance.mark 是几微秒、无分配，打包产物里也会留着（和 main.tsx 的冷启动打点同一套）。
 */
async function reportLoaded<T>(key: string, run: () => Promise<T>): Promise<T> {
  const component = await run();
  performance.mark("hibot:panel-loaded:" + key);
  return component;
}

const loadSettings = async () =>
  (await import("../features/settings/components/settings-panel.js")).SettingsPanel;
const loadApprovals = async () =>
  (await import("../features/approvals/components/approvals-panel.js")).ApprovalsPanel;
const loadTasks = async () => (await import("../features/tasks/components/tasks-panel.js")).TasksPanel;
const loadArchived = async () =>
  (await import("../features/bots/components/archived-panel.js")).ArchivedPanel;
const loadSessions = async () =>
  (await import("../features/sessions/components/sessions-panel.js")).SessionsPanel;
const loadGroupCreate = async () =>
  (await import("../features/sessions/components/group-create-modal.js")).GroupCreateModal;
const loadKeymap = async () => (await import("./keymap-overlay.js")).KeymapOverlay;
const loadBotForm = async () => (await import("../features/bots/components/bot-form-modal.js")).BotFormModal;
const loadOnboarding = async () =>
  (await import("../features/onboarding/onboarding-wizard.js")).OnboardingWizard;
const loadMemory = async () => (await import("../features/memory/memory-panel.js")).MemoryPanel;
const loadCommandPaletteHost = async () =>
  (await import("../features/command/command-palette-host.js")).CommandPaletteHost;

/**
 * 具名导出包成 default 形态是 React.lazy 的要求（它只认 default）。
 *
 * 人格编辑器与头像裁剪器不单独 lazy：它们只被 Bot 表单用到，
 * 跟着那一个 chunk 走就够了，多切一层只是多一次请求。
 */
export const LazySettingsPanel = lazy(async () => ({ default: await reportLoaded("settings", loadSettings) }));
export const LazyApprovalsPanel = lazy(async () => ({ default: await reportLoaded("approvals", loadApprovals) }));
export const LazyTasksPanel = lazy(async () => ({ default: await reportLoaded("tasks", loadTasks) }));
export const LazyArchivedPanel = lazy(async () => ({ default: await reportLoaded("archived", loadArchived) }));
export const LazySessionsPanel = lazy(async () => ({ default: await reportLoaded("sessions", loadSessions) }));
export const LazyGroupCreateModal = lazy(async () => ({ default: await reportLoaded("group", loadGroupCreate) }));
export const LazyKeymapOverlay = lazy(async () => ({ default: await reportLoaded("keymap", loadKeymap) }));
export const LazyBotFormModal = lazy(async () => ({ default: await reportLoaded("botForm", loadBotForm) }));
export const LazyOnboardingWizard = lazy(async () => ({
  default: await reportLoaded("onboarding", loadOnboarding),
}));
export const LazyMemoryPanel = lazy(async () => ({ default: await reportLoaded("memory", loadMemory) }));
export const LazyCommandPaletteHost = lazy(async () => ({
  default: await reportLoaded("commandPalette", loadCommandPaletteHost),
}));

/** 命令面板首次按键的预取；宿主本身保持在懒 chunk 里。 */
export const preloadCommandPaletteHost = () => reportLoaded("commandPalette", loadCommandPaletteHost);

/**
 * 面板 → 预取函数。
 *
 * 点击的同一刻调它：与上面 React.lazy 内部那次 import 是同一个模块请求，
 * 浏览器只会取一次。它取回来的组件还要被记住（见 App 的 panels state）——
 * 只发请求不接管挂载的话，还是要等 React 那一轮重试。
 */
export const PANEL_PRELOAD = {
  settings: () => reportLoaded("settings", loadSettings),
  approvals: () => reportLoaded("approvals", loadApprovals),
  tasks: () => reportLoaded("tasks", loadTasks),
  archived: () => reportLoaded("archived", loadArchived),
  sessions: () => reportLoaded("sessions", loadSessions),
  group: () => reportLoaded("group", loadGroupCreate),
  keymap: () => reportLoaded("keymap", loadKeymap),
  botForm: () => reportLoaded("botForm", loadBotForm),
} as const;

export type PanelKey = keyof typeof PANEL_PRELOAD;

/** 某个面板到货后的组件类型：从预取函数的返回值反推，不手抄第二份 props 定义 */
export type PanelOf<K extends PanelKey> = Awaited<ReturnType<(typeof PANEL_PRELOAD)[K]>>;

/** 已到货的面板组件；null = 这个面板的 chunk 还没求值完 */
export type LoadedPanels = { readonly [K in PanelKey]: PanelOf<K> | null };

export const NO_PANELS_LOADED: LoadedPanels = {
  settings: null,
  approvals: null,
  tasks: null,
  archived: null,
  sessions: null,
  group: null,
  keymap: null,
  botForm: null,
};

/**
 * 记下一个面板到货。
 *
 * 计算属性键（[key]: component 那种写法）拿不到逐键的类型——key 是联合类型时
 * 每个键的组件类型都不同——所以这里收一次断言；调用方仍然受 PanelOf<K> 约束。
 */
export function withPanel<K extends PanelKey>(
  panels: LoadedPanels,
  key: K,
  component: PanelOf<K>,
): LoadedPanels {
  return { ...panels, [key]: component } as LoadedPanels;
}

/**
 * 挂载点用的组件：到货了是真组件（同步挂上），没到货是 React.lazy（走 Suspense 兜底）。
 *
 * 两条路都留着，而不是只留快的那条：没经过 openPanel 的打开入口（快捷键开速查浮层、
 * 深链、空态里的动作按钮）也必须能开，只是慢一次重试；也避免以后新增入口时
 * 忘了预取就停在"打开中…"上。
 *
 * 这里断言了一次类型：React 运行时同时接受函数组件与 React.lazy 对象，但 TS 的
 * union 不能直接当 JSX 元素类型用。props 类型仍然从真组件推出来，写错字段照样报错。
 */
export function mountablePanel<K extends PanelKey>(
  loaded: PanelOf<K> | null,
  lazyPanel: LazyExoticComponent<PanelOf<K>>,
): ComponentType<ComponentProps<PanelOf<K>>> {
  return (loaded ?? lazyPanel) as unknown as ComponentType<ComponentProps<PanelOf<K>>>;
}
