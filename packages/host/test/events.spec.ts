import { describe, expect, it } from "vitest";

/** 连接首帧带进程实例 id：重启后客户端靠它识别"seq 已归零" */
const CONNECTED = /^: connected [0-9a-f-]+\n\n$/;
import { HealthWarn } from "@hibot/protocol";
import { createEventBus, type Subscriber } from "../src/events.js";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

interface Recorder {
  sub: Subscriber;
  chunks: string[];
}

function recorder(): Recorder {
  const chunks: string[] = [];
  return {
    chunks,
    sub: {
      write: (chunk) => {
        chunks.push(chunk);
      },
      close: () => {},
    },
  };
}

/** 帧里的 seq；心跳、连接提示这类没有 id 行，返回 undefined */
function seqOf(chunk: string): number | undefined {
  const raw = /^id: (\d+)\n/.exec(chunk)?.[1];
  return raw === undefined ? undefined : Number(raw);
}

/** data 行里的 JSON；只认 data 行，不靠正则从整帧里捞字段 */
function dataOf(chunk: string): unknown {
  const line = chunk.split("\n").find((candidate) => candidate.startsWith("data: "));
  return line === undefined ? undefined : JSON.parse(line.slice("data: ".length));
}

describe("事件总线：断线回放", () => {
  it("不传 since 只收新事件，一条历史都不补", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    const { sub, chunks } = recorder();
    bus.emit({ type: "tick", n: 1 });
    bus.emit({ type: "tick", n: 2 });

    bus.subscribe(sub);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatch(CONNECTED);

    bus.emit({ type: "tick", n: 3 });
    expect(chunks).toHaveLength(2);
    expect(seqOf(chunks[1] ?? "")).toBe(3);
    bus.closeAll();
  });

  it("since 在缓冲内：只补发 seq 更大的，不重复也不漏", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    const { sub, chunks } = recorder();
    for (let n = 1; n <= 5; n += 1) bus.emit({ type: "tick", n });

    bus.subscribe(sub, { since: 3 });
    expect(chunks[0]).toMatch(CONNECTED);
    expect(chunks.slice(1).map(seqOf)).toEqual([4, 5]);
    expect(chunks.join("")).not.toContain("id: 3\n");

    // 补完之后是正常订阅：新事件继续送达
    bus.emit({ type: "tick", n: 6 });
    expect(seqOf(chunks.at(-1) ?? "")).toBe(6);
    bus.closeAll();
  });

  it("since 已经追上 lastSeq：没有可补的，只发 connected", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    bus.emit({ type: "tick", n: 1 });
    bus.emit({ type: "tick", n: 2 });
    bus.emit({ type: "tick", n: 3 });

    const atTail = recorder();
    bus.subscribe(atTail.sub, { since: 3 });
    expect(atTail.chunks).toHaveLength(1);
    expect(atTail.chunks[0]).toMatch(CONNECTED);

    // 比 lastSeq 还大（客户端记错了 / 换了宿主）同样不补，不能倒着发
    const beyond = recorder();
    bus.subscribe(beyond.sub, { since: 99 });
    expect(beyond.chunks).toHaveLength(1);
    expect(beyond.chunks[0]).toMatch(CONNECTED);
    bus.closeAll();
  });

  it("发 600 条后 since=1：缓冲只剩最近 500 条，先给 EVENT_GAP 再全部补发", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    for (let n = 1; n <= 600; n += 1) bus.emit({ type: "tick", n });
    expect(bus.lastSeq()).toBe(600);

    const { sub, chunks } = recorder();
    bus.subscribe(sub, { since: 1 });

    expect(chunks[0]).toMatch(CONNECTED);
    const warning = chunks[1] ?? "";
    expect(warning).toContain("event: health.warning");
    // 警告帧的 id 用 lastSeq：客户端拿它重连时序号仍然对得上
    expect(seqOf(warning)).toBe(600);

    // 形状必须和 protocol 的 HealthWarn 一致，否则客户端 zod 校验会丢掉它
    const data = HealthWarn.parse(dataOf(warning));
    expect(data).toMatchObject({ type: "health.warning", code: "EVENT_GAP", seq: 600 });
    expect(data.message).toContain("重拉历史");
    expect(typeof data.at).toBe("number");

    const replayed = chunks.slice(2);
    expect(replayed.map(seqOf)).toEqual(Array.from({ length: 500 }, (_, index) => 101 + index));
    expect(new Set(replayed).size).toBe(500);

    // 警告不能占新 seq：下一条真实事件仍然是 601
    expect(bus.emit({ type: "tick", n: 601 })).toBe(601);
    expect(bus.lastSeq()).toBe(601);
    bus.closeAll();
  });

  it("since 正好是缓冲最老一条的前一条：接得上，不报缺口", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    for (let n = 1; n <= 600; n += 1) bus.emit({ type: "tick", n });

    // 缓冲是 101..600；since=100 说明 101 之后一条没丢
    const { sub, chunks } = recorder();
    bus.subscribe(sub, { since: 100 });

    expect(chunks[0]).toMatch(CONNECTED);
    expect(chunks.join("")).not.toContain("health.warning");
    expect(chunks.slice(1).map(seqOf)).toEqual(Array.from({ length: 500 }, (_, index) => 101 + index));
    bus.closeAll();
  });

  it("字节上限 1MB：事件很大时按字节从最老丢弃，剩下的仍是连续一段", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    const padding = "x".repeat(3000);
    for (let n = 1; n <= 400; n += 1) bus.emit({ type: "tick", n, padding });

    const { sub, chunks } = recorder();
    bus.subscribe(sub, { since: 0 });

    // 400 条 × 约 3KB 超过 1MB，老的那一段必须已经丢掉，所以有缺口
    expect(chunks[1]).toContain("event: health.warning");
    const replayed = chunks.slice(2);
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed.length).toBeLessThan(400);
    expect(seqOf(replayed.at(-1) ?? "")).toBe(400);

    const bytes = replayed.reduce((sum, chunk) => sum + Buffer.byteLength(chunk, "utf8"), 0);
    expect(bytes).toBeLessThanOrEqual(1_024 * 1_024);
    bus.closeAll();
  });

  it("lastSeq 返回已分配的最新 seq，没发过事件是 0", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    expect(bus.lastSeq()).toBe(0);

    const { sub } = recorder();
    bus.subscribe(sub, { since: 0 });
    expect(bus.emit({ type: "tick" })).toBe(1);
    expect(bus.emit({ type: "tick" })).toBe(2);
    expect(bus.lastSeq()).toBe(2);
    bus.closeAll();
  });
});

describe("事件总线：连接健壮性（不回归）", () => {
  it("回放写入失败：剔除订阅者，不把异常抛给调用方", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    bus.emit({ type: "tick" });

    let writes = 0;
    const flaky: Subscriber = {
      write: () => {
        writes += 1;
        // connected 写成功，补发第一帧时连接已经断了
        if (writes > 1) throw new Error("断线");
      },
      close: () => {},
    };

    expect(() => bus.subscribe(flaky, { since: 0 })).not.toThrow();
    expect(bus.size()).toBe(0);
    bus.closeAll();
  });

  it("心跳照常 ping；ping 写失败就剔除那个订阅者", async () => {
    const bus = createEventBus({ heartbeatMs: 10 });
    const alive = recorder();
    bus.subscribe(alive.sub);

    let broken = false;
    bus.subscribe({
      write: () => {
        if (broken) throw new Error("断线");
      },
      close: () => {},
    });
    expect(bus.size()).toBe(2);

    await sleep(150);
    broken = true;
    await sleep(150);

    expect(alive.chunks).toContain(": ping\n\n");
    expect(bus.size()).toBe(1);
    bus.closeAll();
  });

  it("广播写失败：剔除坏连接，其它订阅者照收", () => {
    const bus = createEventBus({ heartbeatMs: 60_000 });
    const good = recorder();
    bus.subscribe(good.sub);
    bus.subscribe({
      write: (chunk) => {
        if (chunk.startsWith("id:")) throw new Error("断线");
      },
      close: () => {},
    });
    expect(bus.size()).toBe(2);

    expect(() => bus.emit({ type: "tick" })).not.toThrow();
    expect(bus.size()).toBe(1);
    expect(good.chunks.join("")).toContain("event: tick");
    bus.closeAll();
  });
});
