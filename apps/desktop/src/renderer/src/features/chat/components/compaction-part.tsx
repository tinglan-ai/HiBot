import { useRef, useState, type MouseEvent } from "react";
import { copyText } from "../../../lib/clipboard.js";

interface CompactionPayload {
  foldedCount: number;
  summary: string;
  original?: string[];
}

/**
 * 原文条目两种形态都认：宿主现在写 { id, text }（见 host/src/compaction.ts 的
 * buildOriginalPayload），早期/降级是纯文本。认不出就整块不要——宁可退回摘要，
 * 也不渲染半截原文。
 */
function originalTexts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const texts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      texts.push(item);
      continue;
    }
    const text = typeof item === "object" && item !== null ? (item as { text?: unknown }).text : undefined;
    if (typeof text !== "string") return undefined;
    texts.push(text);
  }
  return texts;
}

function parsePayload(content: string): CompactionPayload {
  try {
    const value: unknown = JSON.parse(content);
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      const original = originalTexts(record["original"]);
      return {
        foldedCount: typeof record["foldedCount"] === "number" ? Math.max(0, record["foldedCount"]) : 0,
        summary: typeof record["summary"] === "string" ? record["summary"] : content,
        ...(original === undefined ? {} : { original }),
      };
    }
  } catch {
    // Older or malformed payloads remain readable as plain text.
  }
  return { foldedCount: 0, summary: content };
}

export function CompactionPart({ content }: { content: string }): React.JSX.Element {
  const anchorRef = useRef<number | null>(null);
  const [copyLabel, setCopyLabel] = useState("复制");
  const payload = parsePayload(content);
  const originals = payload.original ?? [];

  async function copy(): Promise<void> {
    const copied = await copyText(originals.length > 0 ? originals.join("\n\n") : payload.summary);
    setCopyLabel(copied ? "已复制" : "复制失败");
    setTimeout(() => setCopyLabel("复制"), 1500);
  }

  return (
    <details
      className="msg__compaction"
      data-testid="compaction-part"
      onClick={(event: MouseEvent<HTMLDetailsElement>) => {
        anchorRef.current = event.currentTarget.getBoundingClientRect().top;
      }}
      onToggle={(event) => {
        const details = event.currentTarget;
        const before = anchorRef.current;
        if (before === null) return;
        anchorRef.current = null;
        const scrollRoot = details.closest("[data-scroll-viewport]");
        requestAnimationFrame(() => {
          const after = details.getBoundingClientRect().top;
          if (scrollRoot instanceof HTMLElement) scrollRoot.scrollTop += after - before;
        });
      }}
    >
      <summary className="msg__compaction-summary">
        <span>{`更早的 ${payload.foldedCount} 条已折叠`}</span>
        <span className="msg__compaction-preview">{payload.summary}</span>
      </summary>
      <div className="msg__compaction-content">
        {originals.length > 0 ? (
          <ol className="msg__compaction-originals">
            {originals.map((message, index) => <li key={index}>{message}</li>)}
          </ol>
        ) : (
          <p className="msg__compaction-unavailable">原始消息尚未随压缩记录提供；以下为压缩摘要。</p>
        )}
        <pre className="msg__compaction-text">{payload.summary}</pre>
        <button type="button" className="msg__compaction-copy" onClick={() => void copy()}>
          {copyLabel}
        </button>
      </div>
    </details>
  );
}
