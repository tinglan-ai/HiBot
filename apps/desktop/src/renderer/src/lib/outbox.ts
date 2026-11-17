/**
 * 离线待发队列（《03-交互》§4.4）。
 *
 * 只有纯函数放在这里：网络、定时器、React 状态都在 App 里。
 * 队列最容易出错的地方（保序、上限、丢哪一条、失败停在哪）都能不起进程直接单测，
 * 接上网络再调试这些，一次验证要等一次 Electron 启动。
 */

/**
 * 一条待发消息。
 *
 * clientMessageId 在**入队时**就生成：宿主按它做幂等去重，同一条重发不会插两遍。
 * 等 drain 时才生成的话，一次「发出去了但回包丢了」的重发就会变成两条用户消息。
 */
export interface OutboxItem {
  readonly clientMessageId: string;
  /** 发到哪个会话。排队期间用户可能切走，消息不能跟着换地方 */
  readonly sessionId: string;
  readonly text: string;
}

export interface Outbox {
  /** 待发，按入队先后排列（drain 就按这个顺序发） */
  readonly items: readonly OutboxItem[];
  /**
   * 这次断线期间因为超上限被丢掉的条数。
   *
   * 单独计数是为了让界面能说出来。静默丢用户写的话是最糟的一种"成功"：
   * 他以为发出去了，恢复网络后那句话哪都不在。
   */
  readonly dropped: number;
}

/** 5 条是"断一小会儿网"与"离线半天"的分界：再多，恢复时一次性砸出去 20 个回合只会更乱 */
export const OUTBOX_LIMIT = 5;

export const EMPTY_OUTBOX: Outbox = { items: [], dropped: 0 };

/**
 * 入队。
 *
 * 满了丢最老的、保新的：用户刚敲的那句最可能是他现在想要的，
 * 而排队的旧话在恢复后连发出去也往往已经过时了。
 */
export function enqueue(queue: Outbox, item: OutboxItem, limit: number = OUTBOX_LIMIT): Outbox {
  const items = [...queue.items, item];
  if (items.length <= limit) return { items, dropped: queue.dropped };
  const overflow = items.length - limit;
  return { items: items.slice(overflow), dropped: queue.dropped + overflow };
}

/** 一条消息的发送结果，与 client.sendMessage 的失败形状对齐：失败时把原始错误原样往上交 */
export type SendOutcome = { ok: true } | { ok: false; error: unknown };

export interface DrainResult {
  /** 还没送出去的，含失败那一条，保持原顺序 */
  queue: Outbox;
  sent: number;
  /** 停在哪一条、为什么。null = 全部送达 */
  failure: { item: OutboxItem; error: unknown } | null;
}

/**
 * 按入队顺序逐条发，任一条失败就停下。
 *
 * **不跳过失败的那条去发后面的**：那 5 条多半是同一段对话里的一句话接一句话，
 * 跳过去先发后面的，用户看到的就是"回复顺序乱了"。停在原地，下一次
 * drain（下一次重连）从这条重新开始——幂等键保证它不会插两遍。
 */
export async function drain(
  queue: Outbox,
  send: (item: OutboxItem) => Promise<SendOutcome>,
): Promise<DrainResult> {
  let sent = 0;
  for (let index = 0; index < queue.items.length; index += 1) {
    const item = queue.items[index];
    if (item === undefined) break;
    const outcome = await send(item);
    if (!outcome.ok) {
      return {
        queue: { items: queue.items.slice(index), dropped: queue.dropped },
        sent,
        failure: { item, error: outcome.error },
      };
    }
    sent += 1;
  }
  return { queue: { items: [], dropped: queue.dropped }, sent, failure: null };
}
