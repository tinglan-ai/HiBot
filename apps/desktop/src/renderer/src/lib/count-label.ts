/**
 * 计数标签的三态表达。
 *
 * 为什么需要它：0 与"没读到"在数字上完全一样。上一轮四态把错误态本身修对了，
 * 但旁边的计数还在替失败背书——「待处理 0」看起来像"确实没人等你"，
 * 而实际是这次没读到。所以这里不提供"猜"的默认值：调用方必须显式给状态。
 */
export type CountState = "loading" | "error" | "ok";

/**
 * 「已归档（N）」。
 *
 * 只有真的读到了才把数字放进括号里（0 也是有效信息：确实一个都没归档）。
 * 读失败与还没读到都只留「已归档」：括号里的数字是一个承诺，读不到时这个承诺不成立。
 */
export function archiveCountLabel(count: number, state: CountState): string {
  return state === "ok" ? `已归档（${count}）` : "已归档";
}

/**
 * 页签上的纯数字。
 *
 * 读失败返回 null（调用方整块不渲染）：错误框就在页签下面，不需要再用一个
 * 占位符重复"读不到"；加载中给省略号，与「已处理」页签现成的口径一致。
 */
export function countText(count: number, state: CountState): string | null {
  if (state === "error") return null;
  if (state === "loading") return "…";
  return String(count);
}
