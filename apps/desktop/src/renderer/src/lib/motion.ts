/**
 * 动效偏好（HIB-129）。
 *
 * 系统的 prefers-reduced-motion 在 styles.css 里已经生效，但它只能由操作系统决定；
 * 用户在应用里想临时关掉动效（比如正在录屏）没有开关。这里补一个 localStorage 偏好，
 * 语义是"取或"：系统关了动效、或者用户自己勾了，任一成立就不动。
 *
 * 与系统那套分开实现：媒体查询管系统，data-motion 属性管设置，两条 CSS 规则各自独立，
 * 不需要在 JS 里读 matchMedia 再合并——合并反而会在"用户取消勾选但系统开着"时算错。
 */

/** 存储键。改它会丢掉老用户的设置，所以名字里带模块前缀 */
export const MOTION_STORAGE_KEY = "hibot.motion";

/** 只有两态：跟随（默认，交给系统）与强制关闭 */
export type MotionPreference = "system" | "reduced";

/** 只取用到的那几个方法：单测传假实现，不必引 jsdom */
export interface MotionStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface MotionDocument {
  documentElement: {
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
  };
}

/** 读偏好。坏值/没存过一律当"跟随系统"：读到一个不认识的值时不动是最安全的默认 */
export function readMotionPreference(store: MotionStore | null): MotionPreference {
  if (store === null) return "system";
  try {
    return store.getItem(MOTION_STORAGE_KEY) === "reduced" ? "reduced" : "system";
  } catch {
    // 隐私模式/存储被禁时 getItem 会抛：动效偏好不值得让界面起不来
    return "system";
  }
}

/** 写偏好。选"跟随系统"时把键删掉，而不是存一个 "system"：不留下无意义的残留 */
export function writeMotionPreference(store: MotionStore | null, preference: MotionPreference): void {
  if (store === null) return;
  try {
    if (preference === "reduced") store.setItem(MOTION_STORAGE_KEY, "reduced");
    else store.removeItem(MOTION_STORAGE_KEY);
  } catch {
    // 写不进去只是这次不生效，界面照常
  }
}

/** 把偏好落到 <html data-motion>：CSS 靠这个属性关掉动画 */
export function applyMotionPreference(document: MotionDocument, preference: MotionPreference): void {
  if (preference === "reduced") document.documentElement.setAttribute("data-motion", "reduced");
  else document.documentElement.removeAttribute("data-motion");
}
