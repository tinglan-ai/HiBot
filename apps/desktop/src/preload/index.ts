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

export interface HibotUiPrefsPatch {
  closeToTray?: boolean;
  launchAtLogin?: boolean;
  rememberWindow?: boolean;
  theme?: "light" | "dark";
}

export interface HibotBridge {
  readonly origin: string;
  readonly token: string;
  readonly platform: string;
  saveTextFile(input: HibotSaveTextInput): Promise<{ saved: boolean }>;
  /** 导出包与审计 CSV 的落盘：同样是"只收文本、路径由系统选" */
  saveExportFile(input: HibotSaveTextInput): Promise<{ saved: boolean }>;
  /** 导入时让用户挑文件，回文本（用户取消时回 null） */
  openTextFile(input: HibotOpenTextInput): Promise<HibotOpenedText | null>;
  loadUiPrefs(): Promise<unknown>;
  saveUiPrefs(patch: HibotUiPrefsPatch): Promise<unknown>;
  /** 订阅 hibot://open/... 深链，返回退订函数 */
  onDeepLink(callback: (target: unknown) => void): () => void;
}
