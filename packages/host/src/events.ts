/**
 * 事件总线：SSE 订阅者集合 + seq 分配。
 *
 * 存在的理由：seq 必须是**全局单调**的（一个宿主一个序列），
 * 不能按会话各自计数——否则 Last-Event-ID 续传时会串。
 */
export interface Subscriber {
  write(chunk: string): void;
  close(): void;
}

export interface EventBus {
  /** 分配 seq 并广播。返回分配到的 seq。 */
  emit(event: Record<string, unknown> & { type: string }): number;
  /** 新增一个 SSE 订阅者，返回取消函数。 */
  subscribe(sub: Subscriber): () => void;
  /** 当前订阅者数量（健康检查与诊断用）。 */
  size(): number;
  closeAll(): void;
}

export function createEventBus(options: { heartbeatMs?: number } = {}): EventBus {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const subscribers = new Set<Subscriber>();
  const timers = new Map<Subscriber, ReturnType<typeof setInterval>>();
  let seq = 0;

  function forget(sub: Subscriber): void {
    const timer = timers.get(sub);
    if (timer) clearInterval(timer);
    timers.delete(sub);
    subscribers.delete(sub);
  }

  return {
    emit(event) {
      seq += 1;
      const payload = JSON.stringify({ ...event, seq, at: Date.now() });
      const chunk = `id: ${seq}\nevent: ${event.type}\ndata: ${payload}\n\n`;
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

    subscribe(sub) {
      // 首次写也可能失败（连接建立瞬间就断了）：失败就当作没订阅过，
      // 不能让它抛出去——否则一个坏连接会让整个 HTTP 处理抛异常。
      try {
        sub.write(": connected\n\n");
      } catch {
        return () => {};
      }

      subscribers.add(sub);
      const timer = setInterval(() => {
        try {
          sub.write(": ping\n\n");
        } catch {
          forget(sub);
        }
      }, heartbeatMs);
      timers.set(sub, timer);
      return () => forget(sub);
    },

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
