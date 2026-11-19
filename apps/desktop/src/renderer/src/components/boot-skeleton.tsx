/**
 * 首屏静态骨架的摘除（HIB-141「LCP 攻坚」）。
 *
 * 骨架本身（markup + 内联 CSS）在 `renderer/index.html` 里，不在这个文件里：
 * 它必须在入口包下载、解析、执行之前就画出来，而组件的输出只能等到 bundle 跑起来，
 * 那时骨架已经没有意义了。这里只负责在真界面出现的那一刻把它收掉。
 *
 * 为什么在"第一次提交"摘，而不是 `createRoot().render()` 之后立刻摘：
 * `render()` 只是把渲染排进队列（React 19 并发渲染），那一刻 DOM 还没变。
 * 立刻摘骨架，用户会看到一帧没有内容的窗口——把一个"看起来在加载"的界面
 * 换成"卡住了"的界面。MutationObserver 的回调跑在同一帧绘制之前，
 * 那一帧画的就已经是 React 的界面了，中间不留空白。
 */

/** 与 index.html 里的 id 必须一致；单独导出是为了单测和 E2E 都能引同一份常量 */
export const BOOT_SKELETON_ID = "boot-skeleton";

/**
 * 摘掉骨架。
 *
 * 返回"是不是真摘到了"：没有骨架时是 no-op（React 重复提交、HMR、或 index.html
 * 被改坏都不该抛错），返回值让调用方/单测能分辨"摘了"和"本来就没有"。
 */
export function removeBootSkeleton(doc: Pick<Document, "getElementById">): boolean {
  const skeleton = doc.getElementById(BOOT_SKELETON_ID);
  if (skeleton === null) return false;
  skeleton.remove();
  return true;
}

/**
 * React 往 #root 里放下第一个节点之后摘骨架。
 *
 * 判据用 "#root 有子节点"而不是某个具体 testid（比如 composer）：
 * - 它是最早的"真界面已经在 DOM 里"的时刻，骨架该退场了；
 * - 就算 App 首帧渲染的是错误态（读库失败之类），也照样能摘掉——否则骨架会盖着
 *   错误提示，用户连"哪儿坏了"都看不到。
 *
 * 已经提交过（或根本没有 #root）就直接摘，不挂一个永远不会触发的观察者。
 */
export function removeBootSkeletonOnFirstRender(doc: Document): void {
  const root = doc.getElementById("root");
  const skeleton = doc.getElementById(BOOT_SKELETON_ID);
  if (skeleton === null) return;
  let observer: MutationObserver | null = null;
  const clear = (): void => {
    observer?.disconnect();
    observer = null;
    skeleton.remove();
  };
  if (root === null || root.childElementCount > 0) {
    clear();
    return;
  }
  observer = new MutationObserver(clear);
  observer.observe(root, { childList: true });
}
