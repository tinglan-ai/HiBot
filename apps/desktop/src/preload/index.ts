import { contextBridge, ipcRenderer } from "electron";

/**
 * 预加载只暴露三件事：
 * 1. 宿主的 origin 与 token（从 additionalArguments 解析）
 * 2. 窗口控制能力（Electron 独有、不需要跨端复用的部分）
 * 3. 界面/系统偏好（关闭行为、开机自启、窗口记忆）——落盘在主进程，见 main/ui-prefs.ts
 *
 * 业务 RPC 一律走 HTTP/SSE，不在这里加口子（ADR-0002 / RPC 契约 §1）。
 */
function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit?.slice(prefix.length);
}

const origin = readArg("hibot-origin");
const token = readArg("hibot-token");

if (!origin || !token) {
  throw new Error("hiBot: 宿主信息缺失（preload 未收到 origin/token）");
}

/**
 * 首帧骨架的主题：主进程按 ui.json 解析好的 light|dark，由 additionalArguments 带进来。
 *
 * 为什么必须在这里落地：index.html 的内联 CSS 要在入口包下载、执行之前就画出骨架，
 * 而那一刻唯一能读到主题的脚本就是 preload。main.tsx 里的 initTheme 要到入口包执行后
 * 才跑，晚于骨架；等它上色的话，用户手选深色而系统是浅色的交叉组合会先闪一屏浅灰。
 *
 * 时序：preload 执行时 document 已经存在，但 documentElement 还是 null（实测 Electron 45），
 * 所以直接赋值会抛。用 MutationObserver 等 <html> 被解析出来就立刻打上——那一刻样式表
 * 还没开始算，早于首帧；不能等 DOMContentLoaded，那已经在模块脚本（main.tsx）之后了。
 *
 * preload 的 node tsconfig 没有 DOM lib，只声明用到的成员。
 */
interface BootRoot {
  dataset: { theme?: string };
}

interface BootDocument {
  readonly documentElement: BootRoot | null;
}

interface MutationObserverLike {
  observe(target: BootDocument, options: { childList: boolean; subtree: boolean }): void;
  disconnect(): void;
}

type MutationObserverCtor = new (callback: () => void) => MutationObserverLike;

const bootTheme = readArg("hibot-theme");
const bootDocument = (globalThis as { document?: BootDocument }).document;
// 只认这两个值：认不出的（旧外壳、手改参数）留给 CSS 退回系统偏好，别写出一个不存在的主题
if (bootDocument !== undefined && (bootTheme === "light" || bootTheme === "dark")) {
  const applyBootTheme = (): boolean => {
    if (bootDocument.documentElement === null) return false;
    bootDocument.documentElement.dataset.theme = bootTheme;
    return true;
  };
  if (!applyBootTheme()) {
    // web 那套 tsconfig 里 globalThis 自带 DOM 的 MutationObserver，两边签名不同；
    // 先过 unknown 再收窄，避免把两套 lib 的类型混在一起比。
    const Observer = (globalThis as unknown as { MutationObserver?: MutationObserverCtor }).MutationObserver;
    if (Observer !== undefined) {
      const observer = new Observer(() => {
        if (applyBootTheme()) observer.disconnect();
      });
      observer.observe(bootDocument, { childList: true, subtree: true });
    }
  }
}

/**
 * 托盘「新建对话」发过来的通道名。
 *
 * 这一条不做成渲染器 API：真正的"新建一条会话"要动 App.tsx 的会话树，那属于渲染器状态；
 * 外壳能做的、且不需要新协议的动作是"把光标放进输入框"——用户从托盘回来后直接就能打字。
 */
const FOCUS_COMPOSER_CHANNEL = "hibot:focus-composer";

/**
 * preload 同时在 node 与 web 两套 tsconfig 下编译，node 那套没有 DOM lib。
 * 这里只需要 querySelector + focus 两个成员，自己声明最小形状，
 * 免得为了一个 focus() 去动两套 tsconfig 的 lib（那会顺带放开整个 DOM 给主进程代码）。
 */
interface Focusable {
  focus(): void;
}

function focusComposer(): void {
  const doc = (globalThis as { document?: { querySelector(selector: string): Focusable | null } }).document;
  // 等一帧再聚焦：主进程紧接着才调 show()，隐藏窗口里立刻设焦点会被窗口激活流程冲掉
  setTimeout(() => doc?.querySelector('[data-testid="composer"]')?.focus(), 0);
}

ipcRenderer.on(FOCUS_COMPOSER_CHANNEL, focusComposer);

/**
 * 多窗口（ADR-0012）：本窗口编号 + Ctrl+Shift+N 开新窗口。
 *
 * 编号是**同步**问来的（主进程的 hibot:window-id）：渲染器首帧就要把它写进
 * data-window-id，异步的话这个属性会晚一帧出现，读它的东西（E2E、DevTools）就会抖。
 * 这是一次几十微秒的往返，只在页面启动时发生一次。
 */
const WINDOW_ID_CHANNEL = "hibot:window-id";
const rawWindowId: unknown = ipcRenderer.sendSync(WINDOW_ID_CHANNEL);
const windowId: number | null = typeof rawWindowId === "number" ? rawWindowId : null;

/**
 * 新窗口通道。与 main/index.ts 的 NEW_WINDOW_CHANNEL 一致（理由同上：不跨编译单元 import）。
 */
const NEW_WINDOW_CHANNEL = "hibot:new-window";

/**
 * preload 在 node 那套 tsconfig 下没有 DOM lib（见上面 Focusable 的说明），
 * 键盘监听只需要这几个成员，自己声明最小形状，而不是为此放开整个 DOM 给主进程代码。
 */
interface KeyEventLike {
  readonly key: string;
  readonly keyCode: number;
  readonly isComposing: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  preventDefault(): void;
}

interface KeyEventTarget {
  addEventListener(type: "keydown", listener: (event: KeyEventLike) => void, useCapture: boolean): void;
}

/**
 * Ctrl+Shift+N（macOS 上是 ⌘⇧N）开一扇新窗口。
 *
 * 为什么挂在 preload 而不是 App.tsx：开窗口是外壳行为，而渲染器的快捷键注册表
 * （lib/keymap.ts）描述的是"界面里能看到的命令"。挂在 preload 还有个实际好处——
 * React 还没挂载时按下去也不会丢。用捕获阶段：输入框、弹层里的这组键同样是"再开一扇"，
 * 这是外壳级动作，不该被谁 stopPropagation 吃掉。
 *
 * 挂 window 而不是 document：preload 执行时 document 还是初始那个，导航后会被换掉，
 * 监听跟着一起没；window 对象则一直活着（focusComposer 里那套 setTimeout 也是同一个道理）。
 */
function onNewWindowKey(event: KeyEventLike): void {
  // 输入法组词时的按键属于候选词，不能当快捷键
  if (event.isComposing || event.keyCode === 229) return;
  if (event.altKey || event.key.toLowerCase() !== "n" || !event.shiftKey) return;
  // 主修饰键按平台分：Windows/Linux 是 Ctrl，macOS 是 ⌘（与渲染器 lib/keys.ts 同口径）
  if (!(process.platform === "darwin" ? event.metaKey : event.ctrlKey)) return;
  event.preventDefault();
  ipcRenderer.send(NEW_WINDOW_CHANNEL);
}

const keyTarget = globalThis as unknown as Partial<KeyEventTarget>;
keyTarget.addEventListener?.("keydown", onNewWindowKey, true);

/**
 * 深链（HIB-148）：hibot://open/... 由主进程解析成目标后从这里进来。
 *
 * 通道名与 main/deep-link.ts 的 DEEP_LINK_CHANNEL 一致（preload 不 import 主进程代码：
 * 那是两套 tsconfig 与两套构建产物，跨过来会把 electron 依赖带进渲染器的编译单元）。
 *
 * 为什么要在这里攒消息：首启就是深链时，主进程在 did-finish-load 就发了，
 * 而那早于 React 挂 effect（订阅发生在渲染器里）。不攒的话第一条深链必然丢，
 * 而"双击一个链接没反应"是最难复现的一类缺陷。
 */
const DEEP_LINK_CHANNEL = "hibot:deep-link";
/** 攒的上限：外部输入，不能让它变成一块长得离谱的数组 */
const MAX_PENDING_DEEP_LINKS = 8;
const deepLinkListeners = new Set<(target: unknown) => void>();
const pendingDeepLinks: unknown[] = [];

ipcRenderer.on(DEEP_LINK_CHANNEL, (_event, target: unknown) => {
  if (deepLinkListeners.size > 0) {
    // 直接迭代：监听者在回调里退订是安全的（见 renderer/lib/ui-events.ts 的同一处说明）
    for (const listener of deepLinkListeners) listener(target);
    return;
  }
  if (pendingDeepLinks.length >= MAX_PENDING_DEEP_LINKS) pendingDeepLinks.shift();
  pendingDeepLinks.push(target);
});

/** 订阅深链，返回退订函数。订阅时把攒着的补发一遍 */
function onDeepLink(callback: (target: unknown) => void): () => void {
  deepLinkListeners.add(callback);
  while (pendingDeepLinks.length > 0) callback(pendingDeepLinks.shift());
  return () => {
    deepLinkListeners.delete(callback);
  };
}

contextBridge.exposeInMainWorld("hibot", {
  origin,
  token,
  platform: process.platform,
  /** 本窗口的 Electron 编号；多窗口下渲染器靠它在根元素上标 data-window-id */
  windowId,
  /**
   * 把文本存到用户选的位置（导出对话）。
   *
   * 这是唯一一个"渲染器请求落盘"的通道，所以它只收文本、路径由系统保存框决定：
   * 不能让它变成绕过审批的通用写文件入口。
   */
  saveTextFile: async (input: HibotSaveTextInput): Promise<{ saved: boolean }> =>
    // as: ipcRenderer.invoke 的静态类型是 any；主进程侧固定回这个形状，见 main/index.ts
    ipcRenderer.invoke("hibot:save-text", input) as Promise<{ saved: boolean }>,
  /**
   * 存导出包 / 审计 CSV。
   *
   * 和 saveTextFile 的区别只有筛选器与标题（那条固定是 Markdown 的"导出对话"）。
   * 同样只收文本、路径由系统保存框决定：这个通道不是通用的文件写入口。
   */
  saveExportFile: async (input: HibotSaveTextInput): Promise<{ saved: boolean }> =>
    ipcRenderer.invoke("hibot:save-export", input) as Promise<{ saved: boolean }>,
  /**
   * 让用户挑一个文件、读回文本（导入）。只回名字与文本，
   * 渲染器拿不到任意路径的读写能力——那是绕过审批的后门。
   */
  openTextFile: async (input: HibotOpenTextInput): Promise<HibotOpenedText | null> =>
    ipcRenderer.invoke("hibot:open-text", input) as Promise<HibotOpenedText | null>,
  /**
   * 导出诊断包。
   *
   * 与上面两条的区别是**内容是二进制**，所以整段放在主进程做：让渲染器先拿 arrayBuffer
   * 再传回来，等于把几 MB 数据在 JS 里搬两趟，还会顺手给它"读宿主二进制 + 写任意路径"两项能力。
   * 这里只回结果：存到哪了，或者宿主为什么不让导（那句话要原样显示给用户）。
   */
  saveDiagnosticsBundle: async (): Promise<HibotDiagnosticsSaved> =>
    ipcRenderer.invoke("hibot:save-diagnostics") as Promise<HibotDiagnosticsSaved>,
  /*
   * 界面偏好：回的是 unknown 而不是精确类型。
   *
   * 归一化（缺字段怎么办、旧外壳返回什么）统一在渲染器侧的 lib/prefs.ts 做一次，
   * 那里有单测；在这里声明一份类型只会和主进程再维护第三份同样的形状。
   */
  loadUiPrefs: async (): Promise<unknown> => ipcRenderer.invoke("hibot:ui-prefs-get") as Promise<unknown>,
  /** 只允许这四个键；主进程会再校验一遍（见 main/ui-prefs.ts 的 pickUiPatch） */
  saveUiPrefs: async (patch: HibotUiPrefsPatch): Promise<unknown> =>
    ipcRenderer.invoke("hibot:ui-prefs-set", patch) as Promise<unknown>,
  /**
   * 订阅深链。回的是 unknown：解析与校验在两边各做一次（主进程认协议，渲染器认形状），
   * 所以这里不假装自己知道目标长什么样。
   */
  onDeepLink,
} satisfies HibotBridge);

export interface HibotSaveTextInput {
  /** 建议的文件名（不含目录）；用户可以改 */
  defaultName: string;
  content: string;
}

export interface HibotOpenTextInput {
  /** 只收简单扩展名：主进程不接受通配，也不接受 "all files" */
  extensions: string[];
}

export interface HibotOpenedText {
  /** 文件名（不含目录），给界面说"你选的是这份" */
  name: string;
  content: string;
}

/** 诊断包的导出结果。取消保存是 saved:false 且没有 reason——那不是失败 */
export interface HibotDiagnosticsSaved {
  saved: boolean;
  /** 落盘后的完整路径（saved 为 true 时才有） */
  path?: string;
  /** 宿主给的中文原因（例如"诊断包里有疑似密钥…"）；界面原样显示 */
  reason?: string;
}

export interface HibotUiPrefsPatch {
  closeToTray?: boolean;
  launchAtLogin?: boolean;
  rememberWindow?: boolean;
  /** 三态：system 由主进程在下次冷启动时按系统偏好解析 */
  theme?: "light" | "dark" | "system";
}

export interface HibotBridge {
  readonly origin: string;
  readonly token: string;
  readonly platform: string;
  /** 本窗口编号（主进程给的 win.id）。多窗口里每个页面各不相同，拿不到时为 null */
  readonly windowId: number | null;
  saveTextFile(input: HibotSaveTextInput): Promise<{ saved: boolean }>;
  /** 导出包与审计 CSV 的落盘：同样是"只收文本、路径由系统选" */
  saveExportFile(input: HibotSaveTextInput): Promise<{ saved: boolean }>;
  /** 导入时让用户挑文件，回文本（用户取消时回 null） */
  openTextFile(input: HibotOpenTextInput): Promise<HibotOpenedText | null>;
  /** 导出诊断包（zip）：主进程取、主进程落盘，渲染器只收结果 */
  saveDiagnosticsBundle(): Promise<HibotDiagnosticsSaved>;
  loadUiPrefs(): Promise<unknown>;
  saveUiPrefs(patch: HibotUiPrefsPatch): Promise<unknown>;
  /** 订阅 hibot://open/... 深链，返回退订函数 */
  onDeepLink(callback: (target: unknown) => void): () => void;
}
