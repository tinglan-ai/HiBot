import { describe, expect, it } from "vitest";
import {
  classifyProbe,
  PROBE_INTERVAL_MS,
  PROBE_TIMEOUT_MS,
  shouldProbe,
  type ProbeOutcome,
  type ProbeTick,
} from "./health-probe.js";

/** 一个"安静了这么久"的现场。默认：看得见、没有在飞的探测、刚好卡在窗口上 */
function tick(over: Partial<ProbeTick> = {}): ProbeTick {
  return {
    lastAliveAt: 1_000,
    now: 1_000 + PROBE_INTERVAL_MS,
    intervalMs: PROBE_INTERVAL_MS,
    inflight: false,
    hidden: false,
    ...over,
  };
}

function outcome(over: Partial<ProbeOutcome> = {}): ProbeOutcome {
  return { ok: false, startedAt: 4_000, finishedAt: 4_050, lastByteAt: 1_000, ...over };
}

describe("shouldProbe", () => {
  it("刚收到字节就不探：有事件进来的流没什么好怀疑的", () => {
    expect(shouldProbe(tick({ lastAliveAt: 3_900, now: 4_000 }))).toBe(false);
  });

  it("安静满 3 秒探一次；差 1 毫秒都不探", () => {
    expect(shouldProbe(tick())).toBe(true);
    expect(shouldProbe(tick({ now: 1_000 + PROBE_INTERVAL_MS - 1 }))).toBe(false);
  });

  it("探测还在飞时不重复探：一个卡住的宿主不该攒出一串并发请求", () => {
    expect(shouldProbe(tick({ inflight: true }))).toBe(false);
  });

  it("页面看不见时不探：省下来的电比早察觉几秒值", () => {
    expect(shouldProbe(tick({ hidden: true }))).toBe(false);
  });

  it("间隔是参数不是写死的数：调用方传多少就等多久", () => {
    expect(shouldProbe(tick({ now: 2_000, intervalMs: 60_000 }))).toBe(false);
    expect(shouldProbe(tick({ now: 61_000, intervalMs: 60_000 }))).toBe(true);
  });
});

describe("classifyProbe", () => {
  it("探通了：算活着，静默计时从探测结束那一刻重新算", () => {
    const decision = classifyProbe(outcome({ ok: true, finishedAt: 4_120 }));
    expect(decision.verdict).toBe("alive");
    // 重置计时：下一次探测要等到 4_120 + 3 秒，而不是立刻又探一遍
    expect(decision.aliveAt).toBe(4_120);
  });

  it("探不通且这期间一个字节都没有：判断线", () => {
    const decision = classifyProbe(outcome({ ok: false, lastByteAt: 1_000, startedAt: 4_000 }));
    expect(decision.verdict).toBe("down");
    // 断线时基准不往后推：重连之后要能立刻按同一个窗口重新判断
    expect(decision.aliveAt).toBe(1_000);
  });

  it("探测期间流里又来了字节：不判死，坏的是 /v1/health 自己", () => {
    // 这次探测在 4_000 发出，2_500 之后（即探测还没回来时）流里来了一个字节
    const decision = classifyProbe(outcome({ ok: false, startedAt: 4_000, lastByteAt: 4_200 }));
    expect(decision.verdict).toBe("stale");
    // 以字节为准：窗口从现在这个字节重新算
    expect(decision.aliveAt).toBe(4_200);
  });

  it("探测成功盖过「期间有字节」：两种都活着，只是基准不同", () => {
    const decision = classifyProbe(
      outcome({ ok: true, startedAt: 4_000, finishedAt: 4_300, lastByteAt: 4_200 }),
    );
    expect(decision.verdict).toBe("alive");
    expect(decision.aliveAt).toBe(4_300);
  });

  it("超时（ok=false 且没有字节）与 500 走同一条判定：都不通", () => {
    // 超时是 client 那边 abort 出来的，这里只看到 ok=false；两种失败在策略上不该分叉
    expect(classifyProbe(outcome({ ok: false, lastByteAt: 1_000 })).verdict).toBe("down");
  });

  it("探测超时比静默窗口长：探一次不能把下一轮窗口整个吃满", () => {
    // 这是两个常数的关系，不是巧合：超时太久，用户感知到的就是"探测也慢"
    expect(PROBE_TIMEOUT_MS).toBeLessThan(PROBE_INTERVAL_MS);
  });
});
