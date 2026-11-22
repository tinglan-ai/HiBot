/**
 * 「最新 N 行 · N 字节」这一行的真假边界。
 *
 * 0 行 / 0 字节在两种情况下长得一模一样：确实没有输出，和这次根本没读到。
 * 读失败或还没读到首帧时，这一行必须整块消失——数字只能来自一次成功的读取。
 */
export interface OutputHeaderState {
  /** 打开任务后还没读到第一帧输出；此时任何数字都是在猜 */
  loading: boolean;
  /** 读输出失败的原因；非 null 时这行不渲染（错误说明由调用方另行展示） */
  error: string | null;
  /** 已经读到的行数：空输出是 0，那是有效信息 */
  lines: number;
  /** 已经读到的字节数（readTaskOutput 的 nextOffset） */
  bytes: number;
}

export interface OutputHeaderView {
  /** false = 不渲染 task-output-lines 那一行 */
  show: boolean;
  text: string;
}

export function outputHeader(state: OutputHeaderState): OutputHeaderView {
  if (state.loading || state.error !== null) return { show: false, text: "" };
  return { show: true, text: `最新 ${state.lines} 行 · ${state.bytes} 字节` };
}
