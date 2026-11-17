import { describe, expect, it, vi } from "vitest";
import { drain, EMPTY_OUTBOX, enqueue, OUTBOX_LIMIT, type OutboxItem } from "./outbox.js";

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
    expect(result).toEqual({ queue: EMPTY_OUTBOX, sent: 0, failure: null });
  });

  it("丢弃计数跟着队列走：drain 之后界面还能说清丢了几条", async () => {
    let queue = EMPTY_OUTBOX;
    for (let n = 1; n <= OUTBOX_LIMIT + 1; n += 1) queue = enqueue(queue, item(n));
    const result = await drain(queue, async () => ({ ok: true }));
    expect(result.queue.dropped).toBe(1);
  });
});
