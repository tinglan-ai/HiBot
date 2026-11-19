/**
 * SSE 健康探测策略（§4.4）：不是轮询——只在流安静下来时探一次 /v1/health。
 * 探通 = 只是没有事件；探不通 = 断线，立刻上报。30 秒心跳超时仍是兜底。
 */

/** 静默多久探一次（"发完一句、开始觉得不对劲"之前最长的沉默） */
export const PROBE_INTERVAL_MS = 3_000;

/** 探测自己的超时：宿主在本机，这点时间回不来不是慢，是不干活了 */
export const PROBE_TIMEOUT_MS = 1_500;

export interface ProbeTick {
  /** 上次确认还活着的时刻：收到字节，或上次探测成功 */
  lastAliveAt: number;
  now: number;
  intervalMs: number;
  inflight: boolean;
  /** 页面不可见就不探：早察觉几秒换不来什么，省电要紧 */
  hidden: boolean;
}

export function shouldProbe(tick: ProbeTick): boolean {
  if (tick.hidden || tick.inflight) return false;
  return tick.now - tick.lastAliveAt >= tick.intervalMs;
}

export type ProbeVerdict = "alive" | "down" | "stale";

export interface ProbeOutcome {
  ok: boolean;
  startedAt: number;
  finishedAt: number;
  /** 探测期间最新收到的字节时刻 */
  lastByteAt: number;
}

export interface ProbeDecision {
  verdict: ProbeVerdict;
  /** 下次算"活过"的基准：活着就前移，断了原地不动 */
  aliveAt: number;
}

/** 三种结论：探测在飞时流里又来了字节，说明活着的是连接、坏的是 /v1/health */
export function classifyProbe(outcome: ProbeOutcome): ProbeDecision {
  if (outcome.ok) return { verdict: "alive", aliveAt: outcome.finishedAt };
  if (outcome.lastByteAt > outcome.startedAt) {
    return { verdict: "stale", aliveAt: outcome.lastByteAt };
  }
  return { verdict: "down", aliveAt: outcome.lastByteAt };
}
