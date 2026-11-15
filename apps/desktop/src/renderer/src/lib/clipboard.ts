/**
 * 复制到剪贴板。
 *
 * 单独抽出来是因为 navigator.clipboard 在真实桌面里可能被权限/安全上下文拒绝，
 * 失败必须让用户看得见（提示"复制失败"），而不是 Promise 拒绝后静默什么都没发生。
 * 返回 true/false 由调用方决定怎么提示。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
