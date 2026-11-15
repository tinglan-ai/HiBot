import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { applyMotionPreference, readMotionPreference } from "./lib/motion.js";
import "./styles.css";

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
