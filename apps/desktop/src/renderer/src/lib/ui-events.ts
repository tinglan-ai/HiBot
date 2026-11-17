/**
 * 渲染器里的"打开某处"事件（HIB-148）。
 *
 * 深链（hibot://open/...）和通知点击都是同一件事：把用户带到界面的某个位置。
 * 但深链是**外壳**的事件（主进程 → preload → 渲染器），而"打开哪个面板"是渲染器状态
 * （App.tsx 的 approvalsOpen / tasksOpen / 会话切换）。两者之间需要一根线，
 * 这里就是那根线：一个只有订阅与广播的极小总线，不引任何依赖、不碰 React。
 *
 * 为什么不直接把回调塞进 hook 的依赖：App 现在只把「打开需要你」这一个回调传给通知 hook，
 * 「打开任务中心」「切会话」还不在它的签名里。用总线的话，App 以后加一个 switch
 * 就能接管全部三种目标，hook 不用再改一次。
 */

/** 深链与事件总线共用的一种目标形状（与 main/deep-link.ts 的 DeepLinkTarget 结构一致） */
export type UiOpenTarget =
  | { kind: "approvals" }
  | { kind: "tasks" }
  | { kind: "session"; sessionId: string };

type Listener = (target: UiOpenTarget) => void;

const listeners = new Set<Listener>();

/**
 * 订阅。返回退订函数（React 的 useEffect 直接 return 它）。
 *
 * 一个订阅者抛错不该让后面的订阅者收不到：这是"把界面切过去"的通知，
 * 半路炸一个不影响别人——而且它在 useEffect 里跑，抛出来会变成整棵树的白屏。
 */
export function onOpen(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitOpen(target: UiOpenTarget): void {
  // 直接迭代 Set：回调里退订（组件卸载）在规范里是安全的——删掉的项不会再被访问。
  // 这和 lib/theme.ts 的 emit 同一套写法，别为了"稳妥"复制一份数组（一次性事件不需要快照）
  for (const listener of listeners) {
    try {
      listener(target);
    } catch {
      // 见 onOpen 的说明：一个监听者坏掉不拦着别人
    }
  }
}

/**
 * 把外部送来的值归一成目标；不认识的一律 null。
 *
 * 走 IPC 过来的东西同样当外部输入：主进程已经解析过一次（main/deep-link.ts），
 * 但两侧的校验不能只留一份——渲染器单独跑（开发时的浏览器窗口）或旧外壳发来
 * 一个旧格式时，这里必须能自己判断，而不是把 undefined 当 sessionId 用。
 */
export function normalizeOpenTarget(raw: unknown): UiOpenTarget | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as { kind?: unknown; sessionId?: unknown };
  if (record.kind === "approvals" || record.kind === "tasks") return { kind: record.kind };
  if (record.kind === "session" && typeof record.sessionId === "string" && record.sessionId !== "") {
    return { kind: "session", sessionId: record.sessionId };
  }
  return null;
}

/** preload 暴露的深链订阅口；只有这两个能力，别的不要 */
export interface DeepLinkBridge {
  onDeepLink(callback: (target: unknown) => void): () => void;
}

/**
 * 从 window 上取深链订阅口。
 *
 * 取不到就返回 null 而不是抛：单测在 node 里跑（没有 window），开发时也可能用
 * 一个还没有这个通道的旧外壳打开渲染器。两种情况下通知与界面都得照常工作——
 * 深链是锦上添花，不是启动前提。（与 lib/prefs.ts 的 uiPrefsBridge 同一套取法）
 */
export function deepLinkBridge(win: unknown): DeepLinkBridge | null {
  const bridge = (win as { hibot?: { onDeepLink?: unknown } } | null | undefined)?.hibot;
  if (typeof bridge?.onDeepLink !== "function") return null;
  return bridge as unknown as DeepLinkBridge;
}
