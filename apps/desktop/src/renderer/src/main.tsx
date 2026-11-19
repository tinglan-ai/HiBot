import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { removeBootSkeletonOnFirstRender } from "./components/boot-skeleton.js";
import { applyMotionPreference, readMotionPreference } from "./lib/motion.js";
import { currentBridge, saveTheme } from "./lib/prefs.js";
import { getTheme, initTheme, subscribeTheme } from "./lib/theme.js";
import "./styles.css";

/**
 * 冷启动打点（HIB-136）。
 *
 * 《20-前端/02-性能预算与验收》§1.1 的红线（≤1500ms 到可交互）以前从没被量过。
 * 这个数必须在渲染器**自己的**时钟里记：宿主打点只记得到窗口创建，记不到
 * "React 挂完了、输入框能打字了"。用 performance.mark 是因为它几乎零成本
 * （几微秒、无分配），而且打包产物里也留着——压缩器不会删这种有副作用的调用。
 *
 * 名字加 hibot: 前缀：DevTools 的 Performance 面板里会和浏览器自己、第三方库
 * 打的标记混在一张表上，有前缀才一眼认出哪几条是我们的（文档里写的
 * `first-interactive` 就是这里的 `hibot:first-interactive`）。
 */
/** 可交互的判据：对话输入框在 DOM 里就等于"用户能打字了" */
const COMPOSER_SELECTOR = "[data-testid=composer]";

const BOOT_MARKS = {
  /** 本模块开始执行（此时 React/DOM 库已经加载完，还没渲染） */
  script: "hibot:boot-script",
  /** 调完 createRoot().render()，React 还没提交 */
  render: "hibot:render-called",
  /** 渲染后的第一帧：样式与布局已算完，屏幕上是第一版界面 */
  frame: "hibot:first-frame",
  /** 输入框真的在 DOM 里：用户此刻能打字，也就是"可交互" */
  interactive: "hibot:first-interactive",
} as const;

performance.mark(BOOT_MARKS.script);

/**
 * 记下"输入框出现了"的时刻，只做一次。
 *
 * 用 MutationObserver 而不是 rAF 轮询：**实测过 rAF 靠不住**。窗口没显示
 * （E2E 的 HIBOT_HEADLESS、以及"启动后立刻最小化"的真实场景）时 Chromium
 * 几乎不产帧——在这台机器上是 1.2 秒里 2 帧。用 rAF 记打点，把一个 800ms 的
 * 启动记成 1400ms，还是记成 900ms，取决于那台机器当时有没有在合成画面。
 * MutationObserver 是微任务，插入 DOM 后立刻回调，和帧率无关。
 *
 * 代价：不含"这一帧画出来了"的时间（真正可见还差一次合成）。报告的冷启动一节
 * 用的是首绘（first-contentful-paint）和这份插入时刻两个数，差多少写得清清楚楚。
 *
 * 选择器用 [data-testid=composer]：它是 143 条 E2E 依赖的稳定锚点，
 * 比 ".composer textarea" 这类类名组合更不容易过期。
 */
function markFirstInteractive(): void {
  performance.mark(BOOT_MARKS.render);
  if (document.querySelector(COMPOSER_SELECTOR) !== null) {
    performance.mark(BOOT_MARKS.interactive);
    return;
  }
  const observer = new MutationObserver(() => {
    if (document.querySelector(COMPOSER_SELECTOR) === null) return;
    performance.mark(BOOT_MARKS.interactive);
    observer.disconnect();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  /**
   * 第一帧单独记：它必须靠 rAF（"画出来"这件事只有帧知道），
   * 所以在无帧环境里它会偏晚——报告里按"仅供参考"处理，不当指标。
   */
  requestAnimationFrame(() => performance.mark(BOOT_MARKS.frame));
  // 兜底：10 秒还没出现就断开，不留一个永远挂着的观察者（真出问题由测量脚本判超时）
  setTimeout(() => observer.disconnect(), 10_000);
}

/**
 * 主题先于动效落地，两者都必须在 React 挂载之前。
 *
 * 主题晚一帧的代价最大：用户会先看到一整屏浅色界面再跳成深色，比没有这个功能还难看。
 * 所以这里直接读 localStorage 并给 <html> 打上 data-theme/data-accent，
 * 组件树从第一帧起就在正确的配色里渲染。index.html 里那段内联 <style>
 * 兜的是"连这份 CSS 都还没落地"的更早一瞬。
 */
initTheme();

/**
 * 把解析出来的主题同步给主进程，供**下次**冷启动时给窗口定底色。
 *
 * 窗口的 backgroundColor 只能在 new BrowserWindow 那一刻给，那时渲染器还没跑，
 * 主进程读不到 localStorage——所以只能提前写进 <HIBOT_HOME>/ui.json（HIB-144）。
 * 订阅只为了"改完立刻同步"：用户切到深色后马上关掉应用，下次起屏也得是深色。
 */
const prefsBridge = currentBridge();
saveTheme(prefsBridge, getTheme().resolved);
subscribeTheme(() => saveTheme(prefsBridge, getTheme().resolved));

/**
 * 动效偏好在 React 挂载之前就落到 <html>。
 *
 * 放在 App 的 effect 里会晚一帧：面板从 0 透明度淡入的那一帧已经播出去了，
 * 对"我明确关掉了动效"的用户来说，那一闪就是设置没生效的样子。
 */
applyMotionPreference(document, readMotionPreference(window.localStorage));

const el = document.getElementById("root");
if (!el) throw new Error("#root not found");

createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

/**
 * index.html 里那块静态骨架到这里才退场（HIB-141）。
 *
 * 必须在 render() 之后调：它挂的观察者等的是"React 第一次提交"。
 * 不在这里直接 remove() 的原因见 components/boot-skeleton.tsx 顶部——
 * render() 只是排队，那一刻 DOM 还没变，早摘就是给用户看一帧空白。
 */
removeBootSkeletonOnFirstRender(document);

// 渲染已经排队：从这一帧起数到输入框出现的那一帧
markFirstInteractive();