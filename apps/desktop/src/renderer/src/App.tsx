import { useEffect, useState } from "react";
import type { HealthResponse } from "@hibot/protocol";

type Conn =
  | { kind: "connecting" }
  | { kind: "online"; health: HealthResponse; latencyMs: number }
  | { kind: "offline"; error: string };

export function App(): React.JSX.Element {
  const [conn, setConn] = useState<Conn>({ kind: "connecting" });

  useEffect(() => {
    let cancelled = false;
    const { origin, token } = window.hibot;

    async function probe(): Promise<void> {
      const t0 = performance.now();
      try {
        const res = await fetch(`${origin}/v1/health`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const health = (await res.json()) as HealthResponse;
        if (!cancelled) {
          setConn({ kind: "online", health, latencyMs: Math.round(performance.now() - t0) });
        }
      } catch (e) {
        if (!cancelled) setConn({ kind: "offline", error: e instanceof Error ? e.message : String(e) });
      }
    }

    void probe();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">HiBot</span>
        <StatusPill conn={conn} />
      </header>

      <main className="stage">
        <div className="card">
          <h1>宿主已就绪</h1>
          <p className="muted">
            这是垂直切片的第一刀：窗口 → 主进程宿主 → HTTP 探测。
            下一步接 SSE 事件流与第一条流式消息。
          </p>

          <dl className="facts">
            <Fact label="宿主地址" value={window.hibot.origin} mono />
            <Fact label="平台" value={window.hibot.platform} />
            {conn.kind === "online" ? (
              <>
                <Fact label="协议版本" value={`v${conn.health.protocolVersion}`} />
                <Fact label="往返耗时" value={`${conn.latencyMs} ms`} />
                <Fact label="已运行" value={formatUptime(conn.health.uptimeMs)} />
              </>
            ) : null}
          </dl>
        </div>
      </main>
    </div>
  );
}

function StatusPill({ conn }: { conn: Conn }): React.JSX.Element {
  const map = {
    connecting: { text: "连接中", cls: "pill--idle" },
    online: { text: "已连接", cls: "pill--ok" },
    offline: { text: "未连接", cls: "pill--bad" },
  } as const;
  const s = map[conn.kind];
  return (
    <span className={`pill ${s.cls}`} title={conn.kind === "offline" ? conn.error : undefined}>
      <span className="pill__dot" aria-hidden="true" />
      {s.text}
    </span>
  );
}

function Fact(props: { label: string; value: string; mono?: boolean }): React.JSX.Element {
  return (
    <>
      <dt>{props.label}</dt>
      <dd className={props.mono ? "mono" : undefined}>{props.value}</dd>
    </>
  );
}

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${s % 60} 秒`;
}
