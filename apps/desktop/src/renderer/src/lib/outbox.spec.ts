import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./client.js";
import {
  classifySendError,
  classifySendFailure,
  drain,
  EMPTY_OUTBOX,
  enqueue,
  OUTBOX_LIMIT,
  type OutboxItem,
} from "./outbox.js";

/** 造一条待发消息。id 与 text 同源，断言"发的是哪一条"时不用再对照表 */
function item(n: number): OutboxItem {
  return { clientMessageId: `id-${n}`, sessionId: "s1", text: `第 ${n} 条` };
}

describe("enqueue", () => {
  it("按入队顺序追加，不改变已有顺序", () => {
    const queue = enqueue(enqueue(EMPTY_OUTBOX, item(1)), item(2));
    expect(queue.items.map((i) => i.text)).toEqual(["第 1 条", "第 2 条"]);
    expect(queue.dropped).toBe(0);
  });

  it("满了丢最老的，并把丢弃条数记下来", () => {
    let queue = EMPTY_OUTBOX;
    for (let n = 1; n <= OUTBOX_LIMIT + 2; n += 1) queue = enqueue(queue, item(n));
    // 上限 5：留下的是最后 5 条，最早的两条被丢
    expect(queue.items.map((i) => i.text)).toEqual(["第 3 条", "第 4 条", "第 5 条", "第 6 条", "第 7 条"]);
    // 丢弃必须可数：界面要说"有 2 条被丢弃"，静默丢等于骗用户"发出去了"
    expect(queue.dropped).toBe(2);
  });

  it("上限是参数而不是写死 5：调用方传多少就用多少", () => {
    const queue = enqueue(enqueue(EMPTY_OUTBOX, item(1), 1), item(2), 1);
    expect(queue.items.map((i) => i.text)).toEqual(["第 2 条"]);
    expect(queue.dropped).toBe(1);
  });

  it("入队不修改原队列对象（React 状态靠引用变化才知道要重渲染）", () => {
    const before = enqueue(EMPTY_OUTBOX, item(1));
    const after = enqueue(before, item(2));
    expect(before.items).toHaveLength(1);
    expect(after).not.toBe(before);
  });
});

describe("drain", () => {
  it("按入队顺序逐条发，全成功就清空", async () => {
    const queue = enqueue(enqueue(enqueue(EMPTY_OUTBOX, item(1)), item(2)), item(3));
    const order: string[] = [];
    const result = await drain(queue, async (one) => {
      order.push(one.text);
      return { ok: true };
    });
    expect(order).toEqual(["第 1 条", "第 2 条", "第 3 条"]);
    expect(result.sent).toBe(3);
    expect(result.queue.items).toEqual([]);
    expect(result.failure).toBeNull();
  });

  it("任一条失败就停下，失败那条及其后面的都留着", async () => {
    const queue = enqueue(enqueue(enqueue(EMPTY_OUTBOX, item(1)), item(2)), item(3));
    const send = vi.fn(async (one: OutboxItem) =>
      one.text === "第 2 条" ? { ok: false as const, error: new Error("断了") } : { ok: true as const },
    );
    const result = await drain(queue, send);
    // 第 3 条一次都没尝试：乱序把后面的先发出去，恢复后用户看到的就是回复对不上
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.sent).toBe(1);
    expect(result.queue.items.map((i) => i.text)).toEqual(["第 2 条", "第 3 条"]);
    expect(result.failure?.item.text).toBe("第 2 条");
    expect(result.failure?.error).toBeInstanceOf(Error);
  });

  it("发送时用的是入队时那个幂等键，不重新生成", async () => {
    const queue = enqueue(EMPTY_OUTBOX, item(1));
    const seen: string[] = [];
    await drain(queue, async (one) => {
      seen.push(one.clientMessageId);
      return { ok: true };
    });
    expect(seen).toEqual(["id-1"]);
  });

  it("空队列什么都不做", async () => {
    const send = vi.fn(async () => ({ ok: true as const }));
    const result = await drain(EMPTY_OUTBOX, send);
    expect(send).not.toHaveBeenCalled();
    expect(result).toEqual({ queue: EMPTY_OUTBOX, sent: 0, failure: null, discarded: [] });
  });

  it("丢弃计数跟着队列走：drain 之后界面还能说清丢了几条", async () => {
    let queue = EMPTY_OUTBOX;
    for (let n = 1; n <= OUTBOX_LIMIT + 1; n += 1) queue = enqueue(queue, item(n));
    const result = await drain(queue, async () => ({ ok: true }));
    expect(result.queue.dropped).toBe(1);
  });
});

describe("发送失败的分类（还会好 / 永远不行）", () => {
  /*
   * 九个状态码一次摆齐：左边是宿主的回答，右边是"用户还要不要再等"。
   * 判错的方向不对称——把可重试判成永久 = 用户写的话被丢掉；把永久判成可重试 =
   * 一条死请求永远挡在队首（上一轮卡的正是这一边）。
   */
  it("4xx 里除 408/429 都是永久失败，408/429/5xx 可重试", () => {
    const kinds = [400, 401, 403, 404, 408, 413, 429, 500, 502].map((status) => [
      status,
      classifySendFailure(status, "宿主给的原因").kind,
    ]);
    expect(kinds).toEqual([
      // 参数错误、没权限、会话没了、文本太长：再发一万次也是同一个结果
      [400, "permanent"],
      [401, "permanent"],
      [403, "permanent"],
      [404, "permanent"],
      // "现在不行"而不是"这条不行"：超时与限流下一次可能就好了
      [408, "retryable"],
      [413, "permanent"],
      [429, "retryable"],
      [500, "retryable"],
      [502, "retryable"],
    ]);
  });

  it("网络错误（拿不到状态码）当可重试：判死一条消息的代价是用户的话被丢掉", () => {
    expect(classifySendFailure(null, "Failed to fetch")).toEqual({
      kind: "retryable",
      reason: "Failed to fetch",
    });
  });

  it("原因原样带出来；没给原因时也说清是 HTTP 几 / 网络不通", () => {
    expect(classifySendFailure(413, "消息太长：超过 4096 字").reason).toBe("消息太长：超过 4096 字");
    expect(classifySendFailure(400, "   ").reason).toBe("HTTP 400");
    expect(classifySendFailure(null, "").reason).toBe("网络不通");
  });

  it("ApiError 带状态就能判永久；fetch 自己抛的错没有状态，一律可重试", () => {
    expect(classifySendError(new ApiError("会话不存在", 404))).toEqual({
      kind: "permanent",
      reason: "会话不存在",
    });
    expect(classifySendError(new TypeError("Failed to fetch")).kind).toBe("retryable");
  });
});

describe("drain 遇到永久失败：丢掉那一条，接着发后面的", () => {
  it("队首是 4xx：摘掉它、后面那条照样发出去，并把原因交上来", async () => {
    const queue = enqueue(enqueue(EMPTY_OUTBOX, item(1)), item(2));
    const send = vi.fn(async (one: OutboxItem) =>
      one.text === "第 1 条"
        ? { ok: false as const, error: new ApiError("消息太长", 413) }
        : { ok: true as const },
    );
    const result = await drain(queue, send);
    // 后面那条没被这条死请求挡住——上一轮就是在这里卡住的
    expect(result.sent).toBe(1);
    expect(result.queue.items).toEqual([]);
    // 它不算"要重试的失败"：已经在队列外面了，不会在下一次重连接着挡路
    expect(result.failure).toBeNull();
    // 但也不能就这么消失：原因要能说给用户听（界面靠它说"没能发出去"）
    expect(result.discarded.map((one) => [one.item.text, one.reason])).toEqual([["第 1 条", "消息太长"]]);
  });

  it("一串永久失败全丢掉，可重试的那条仍然让剩下的停在队里", async () => {
    const queue = enqueue(enqueue(enqueue(enqueue(EMPTY_OUTBOX, item(1)), item(2)), item(3)), item(4));
    const seen: string[] = [];
    const send = vi.fn(async (one: OutboxItem) => {
      seen.push(one.text);
      if (one.text === "第 3 条") return { ok: false as const, error: new TypeError("Failed to fetch") };
      if (one.text === "第 4 条") return { ok: true as const };
      return { ok: false as const, error: new ApiError("参数不对", 400) };
    });
    const result = await drain(queue, send);
    // 第 4 条一次都没发：顺序就是用户看到的顺序，不能先发后面的
    expect(seen).toEqual(["第 1 条", "第 2 条", "第 3 条"]);
    expect(result.discarded.map((one) => one.item.text)).toEqual(["第 1 条", "第 2 条"]);
    expect(result.queue.items.map((one) => one.text)).toEqual(["第 3 条", "第 4 条"]);
    expect(result.failure?.item.text).toBe("第 3 条");
  });

  it("全是永久失败时队列清空，丢弃的条数与原因都交出来", async () => {
    const queue = enqueue(enqueue(EMPTY_OUTBOX, item(1)), item(2));
    const result = await drain(queue, async () => ({ ok: false, error: new ApiError("会话没了", 404) }));
    expect(result.queue.items).toEqual([]);
    expect(result.sent).toBe(0);
    expect(result.failure).toBeNull();
    expect(result.discarded.map((one) => one.reason)).toEqual(["会话没了", "会话没了"]);
  });

  it("没有失败时不带任何丢弃", async () => {
    const result = await drain(enqueue(EMPTY_OUTBOX, item(1)), async () => ({ ok: true }));
    expect(result.discarded).toEqual([]);
  });
});

