import { useEffect, useRef } from "react";

/**
 * 焦点陷阱要管到的元素。
 * summary 必须算进去：它是 <details> 的开关，漏了它键盘就跳不进「看看参数」。
 */
const FOCUSABLE_SELECTOR =
  "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href]";

/**
 * 真正能聚焦的元素。
 *
 * display:none 的 input 也会被 querySelectorAll 找到（上传头像的 file input 就是），
 * 把它算进陷阱会让 Tab 落到一个看不见的元素上，焦点像消失了一样。
 */
function focusablesInside(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => element.getClientRects().length > 0,
  );
}

/** Tab 不该摸到遮罩后面的输入框（设计系统 §4 Dialog：焦点陷阱） */
export function keepFocusInside(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab") return;
  const focusables = focusablesInside(event.currentTarget);
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * 弹层打开时把焦点收进来，关掉时还给触发它的那个按钮。
 *
 * 只在面板上挂 onKeyDown 是不够的：焦点还留在触发按钮上时，按 Tab 走的是遮罩后面的元素，
 * 焦点陷阱等于没生效，读屏用户也会以为自己还在页面上。Esc 也交给它——
 * 五个弹层原本各抄了一份同样的监听，口径分开写迟早有一处漏。
 */
export function useDialogFocus<T extends HTMLElement>(onClose: () => void): React.RefObject<T | null> {
  const dialogRef = useRef<T>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    // 优先聚焦第一个可聚焦元素（输入框或按钮）；没有就聚焦面板本身（面板带 tabIndex={-1}）
    (dialog === null ? null : (focusablesInside(dialog)[0] ?? dialog))?.focus();

    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // 触发它的按钮可能已经不在 DOM 里（比如被归档掉了），那就别抢焦点
      if (opener?.isConnected) opener.focus();
    };
  }, [onClose]);

  return dialogRef;
}
