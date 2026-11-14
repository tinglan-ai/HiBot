import { randomUUID } from "node:crypto";

/**
 * 事件总线：SSE 订阅者集合 + seq 分配 + 断线回放缓冲。
 *
 * 存在的理由：seq 必须是**全局单调**的（一个宿主一个序列），
 * 不能按会话各自计数——否则 Last-Event-ID 续传时会串。
 */
export interface Subscriber {
  write(chunk: string): void;
  close(): void;
}

export interface SubscribeOptions {
  /** 客户端最后收到的事件 seq；不传 = 只收新事件 */
  since?: number;
}

export interface EventBus {
  /** 分配 seq 并广播。返回分配到的 seq。 */
  emit(event: Record<string, unknown> & { type: string }): number;
  /**
   * 新增一个 SSE 订阅者，返回取消函数。
   * 带 since 时会先补发缓冲里客户端错过的事件（含缺口提示）。
   */
  subscribe(sub: Subscriber, options?: SubscribeOptions): () => void;
  /** 已分配的最新 seq；还没发过事件是 0。客户端重连后拿它判断有没有缺口。 */
  lastSeq(): number;
  /** 当前订阅者数量（健康检查与诊断用）。 */
  size(): number;
  closeAll(): void;
}

/**
 * 回放缓冲只留最近这么多条。
 * 断线太久的客户端本来就该重拉历史，不是回放能救的，缓冲再大也只是白占内存。
 */
const MAX_BUFFERED_EVENTS = 500;

/** 再压一层字节上限：单条事件可达几十 KB，只按条数封顶会吃掉几十 MB 常驻内存。 */
const MAX_BUFFERED_BYTES = 1_024 * 1_024;

/** 缺口提示直接展示给用户，所以这句话要能独立看懂 */
const GAP_MESSAGE = "断线期间的事件已丢失，需要重拉历史";

interface BufferedEvent {
  seq: number;
  /**
   * 已经拼好的整帧（id/event/data 三行）。
   * 存整帧而不是 event 对象：回放必须与实时流逐字节一致，
   * 重新格式化会把发送时刻 at 改掉，也不是当时那一帧了。
   */
  chunk: string;
}

export function createEventBus(options: { heartbeatMs?: number } = {}): EventBus {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  /**
   * 进程实例 id。
   *
   * 重启后 seq 会从 1 重新开始，而客户端手里还揣着旧实例的 lastSeq——
   * 只靠 seq 无法区分"重放旧事件"和"换了一个宿主"。这个 id 写进 SSE 首帧的注释里，
   * 客户端发现它变了就知道该把进度归零并重拉历史。
   */
  const instanceId = randomUUID();
  const subscribers = new Set<Subscriber>();
  const timers = new Map<Subscriber, ReturnType<typeof setInterval>>();
  const buffered: BufferedEvent[] = [];
  let bufferedBytes = 0;
  let seq = 0;

  function forget(sub: Subscriber): void {
    const timer = timers.get(sub);
    if (timer) clearInterval(timer);
    timers.delete(sub);
    subscribers.delete(sub);
  }

  /**
   * 缺口警告帧。id 用 lastSeq 而不是新 seq：
   * 客户端把它当 Last-Event-ID 重连时仍然对得上，警告本身也不能把序号往后推。
   */
  function gapWarningChunk(): string {
    const at = Date.now();
    const payload = JSON.stringify({
      type: "health.warning",
      code: "EVENT_GAP",
      message: GAP_MESSAGE,
      seq,
      at,
    });
    return `id: ${seq}\nevent: health.warning\ndata: ${payload}\n\n`;
  }

  /** 从最老的一端丢，直到条数与字节两条上限都满足。 */
  function trimBuffer(): void {
    while (buffered.length > MAX_BUFFERED_EVENTS || bufferedBytes > MAX_BUFFERED_BYTES) {
      const dropped = buffered.shift();
      if (dropped === undefined) break;
      bufferedBytes -= Buffer.byteLength(dropped.chunk, "utf8");
    }
  }

  /**
   * 只回放给一个订阅者，不碰 seq 也不改缓冲。
   * 缺口判定：缓冲最老的一条正好是 since 的下一条才叫接得上；
   * 断开期间丢了中间的事件时，必须让客户端知道该重拉历史，而不是默默少一段。
   */
  function replay(sub: Subscriber, since: number): void {
    const oldest = buffered[0];
    if (oldest === undefined || oldest.seq > since + 1) {
      sub.write(gapWarningChunk());
    }
    for (const entry of buffered) {
      if (entry.seq > since) sub.write(entry.chunk);
    }
  }

  return {
    emit(event) {
      seq += 1;
      const payload = JSON.stringify({ ...event, seq, at: Date.now() });
      const chunk = `id: ${seq}\nevent: ${event.type}\ndata: ${payload}\n\n`;
      buffered.push({ seq, chunk });
      bufferedBytes += Buffer.byteLength(chunk, "utf8");
      trimBuffer();
      for (const sub of subscribers) {
        try {
          sub.write(chunk);
        } catch {
          // 写失败说明连接已断：清掉，不要让它拖垮整轮广播
          forget(sub);
        }
      }
      return seq;
    },

    subscribe(sub, subscribeOptions) {
      // 首次写也可能失败（连接建立瞬间就断了）：失败就当作没订阅过，
      // 不能让它抛出去——否则一个坏连接会让整个 HTTP 处理抛异常。
      try {
        sub.write(`: connected ${instanceId}\n\n`);
      } catch {
        return () => {};
      }

      // 先登记再回放：回放中途写失败可以复用 forget 这条清理路径。
      // 回放是同步的，登记与回放之间不会有新事件插进来。
      subscribers.add(sub);
      const timer = setInterval(() => {
        try {
          sub.write(": ping\n\n");
        } catch {
          forget(sub);
        }
      }, heartbeatMs);
      timers.set(sub, timer);

      const since = subscribeOptions?.since;
      if (since !== undefined && Number.isInteger(since) && since >= 0 && since < seq) {
        try {
          replay(sub, since);
        } catch {
          // 回放写不进去说明连接已经断了：剔除即可，异常不能抛给 HTTP 层
          forget(sub);
        }
      }
      return () => forget(sub);
    },

    lastSeq: () => seq,

    size: () => subscribers.size,

    closeAll() {
      for (const sub of subscribers) {
        const timer = timers.get(sub);
        if (timer) clearInterval(timer);
        try {
          sub.close();
        } catch {
          /* already closed */
        }
      }
      subscribers.clear();
      timers.clear();
    },
  };
}
