import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { applyMotionPreference, readMotionPreference } from "./lib/motion.js";
import { currentBridge, saveTheme } from "./lib/prefs.js";
import { getTheme, initTheme, subscribeTheme } from "./lib/theme.js";
import "./styles.css";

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
