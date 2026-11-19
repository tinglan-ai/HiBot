/**
 * 离线待发队列（《03-交互》§4.4）。
 *
 * 只有纯函数放在这里：网络、定时器、React 状态都在 App 里。
 * 队列最容易出错的地方（保序、上限、丢哪一条、失败停在哪）都能不起进程直接单测，
 * 接上网络再调试这些，一次验证要等一次 Electron 启动。
 */

import { ApiError } from "./client.js";
import { errorText } from "./error.js";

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

/** 还会好 / 永远不行。后者再试一万次也是同一个结果，只是挡着后面的话 */
export type SendFailureKind = "retryable" | "permanent";

export interface SendFailure {
  readonly kind: SendFailureKind;
  /** 给用户看的原因，就是宿主或网络给的那句话 */
  readonly reason: string;
}

/** 4xx 里这两种是"现在不行"，不是"这条不行"：超时与限流，下一次可能就好了 */
const TRANSIENT_4XX: readonly number[] = [408, 429];

/**
 * 一次发送失败该不该再试。
 *
 * 判据只有一条：**这条请求自己**还有没有可能成功。
 * - 4xx（408/429 除外）是请求本身的问题——会话没了、文本超长、参数不合法。
 *   留在队首重试只会一直挡住后面的消息：用户以为在等网络，其实在等一个死请求。
 * - 408/429/5xx 是服务端说"现在不行"；网络错误、超时（status 为 null）连响应都没拿到。
 *   这两种都必须留在队首等下一次——判死一条消息的代价是用户写的话被丢掉，比多发一次贵得多。
 *
 * status 与 body 是入参而不是从错误对象里现读：这样这条判定能不起进程、不造 ApiError
 * 就把每个状态码覆盖一遍（见 outbox.spec.ts）。
 */
export function classifySendFailure(status: number | null, body: string): SendFailure {
  const detail = body.trim();
  // 没给原因时也要说人话：至少告诉用户是"网络"还是"HTTP 400"
  const reason = detail === "" ? (status === null ? "网络不通" : `HTTP ${status}`) : detail;
  if (status === null) return { kind: "retryable", reason };
  if (status >= 500 || TRANSIENT_4XX.includes(status)) return { kind: "retryable", reason };
  // 只有 4xx 能确定是"请求本身"的问题；2xx/3xx 走到这里说明别处出了岔子，不敢判死
  if (status >= 400 && status < 500) return { kind: "permanent", reason };
  return { kind: "retryable", reason };
}

/**
 * 发送错误 → 失败分类。
 *
 * 判别依据是 client 抛的 ApiError 带没带 HTTP 状态：带状态说明请求到达了宿主，
 * 它能告诉我们"这条永远不行"；fetch 自己抛的（断网、宿主没起来）没有状态，一律当可重试。
 */
export function classifySendError(error: unknown): SendFailure {
  if (error instanceof ApiError) return classifySendFailure(error.status, error.message);
  return classifySendFailure(null, errorText(error));
}

/** 一条被永久放弃的消息。内容留着（「重新发送」唯一的来源），原因要说给用户听 */
export interface DiscardedSend {
  readonly item: OutboxItem;
  readonly reason: string;
}

export interface DrainResult {
  /** 还没送出去的，含**可重试**失败那一条，保持原顺序 */
  queue: Outbox;
  sent: number;
  /** 停在哪一条、为什么（可重试的那种）。null = 没有需要重试的 */
  failure: { item: OutboxItem; error: unknown } | null;
  /**
   * 这一轮被放弃的（永久失败），**已经从队列里摘掉了**。
   *
   * 必须往上交：队列是"待发"的意思，装不下"再也发不出去"的东西，可是用户写的话
   * 不能就这么没了痕迹——界面拿它说一句"有 1 条没能发出去：<原因>"。静默丢是最糟的那种"成功"。
   */
  discarded: readonly DiscardedSend[];
}

/**
 * 按入队顺序逐条发。
 *
 * **可重试的失败就地停下**：那 5 条多半是同一段对话里的一句话接一句话，
 * 跳过去先发后面的，用户看到的就是"回复顺序乱了"。停在原地，下一次
 * drain（下一次重连）从这条重新开始——幂等键保证它不会插两遍。
 *
 * **永久失败的那条例外**：它再等一万次重连也还是同一个 4xx。丢掉它、接着发后面的，
 * 才是用户真正想要的"别让这一句挡住其余的话"；丢掉的记进 discarded，交给界面说清楚。
 */
export async function drain(
  queue: Outbox,
  send: (item: OutboxItem) => Promise<SendOutcome>,
): Promise<DrainResult> {
  const remaining: OutboxItem[] = [];
  const discarded: DiscardedSend[] = [];
  let sent = 0;
  let stopped = false;
  let failure: DrainResult["failure"] = null;
  for (const item of queue.items) {
    // 已经停在一条可重试的失败上：后面的不动，原样留在队列里
    if (stopped) {
      remaining.push(item);
      continue;
    }
    const outcome = await send(item);
    if (outcome.ok) {
      sent += 1;
      continue;
    }
    const classified = classifySendError(outcome.error);
    if (classified.kind === "permanent") {
      discarded.push({ item, reason: classified.reason });
      continue;
    }
    stopped = true;
    failure = { item, error: outcome.error };
    remaining.push(item);
  }
  return { queue: { items: remaining, dropped: queue.dropped }, sent, failure, discarded };
}
