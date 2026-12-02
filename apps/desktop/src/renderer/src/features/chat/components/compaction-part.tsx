import { useRef, useState, type MouseEvent } from "react";
import type { CompactionPayload as ProtocolCompactionPayload } from "@hibot/protocol";
import type { HibotClient } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { errorText } from "../../../lib/error.js";

const MAX_SUMMARY_BYTES = 8192;

interface ParsedCompactionPayload {
  foldedCount: number;
  summary: string;
  level: number;
  coversFromSeq: number;
  coversToSeq: number;
  superseded?: boolean;
  edited?: boolean;
  editedAt?: number;
  original?: string[];
}

export function validateCompactionSummary(value: string): { valid: boolean; bytes: number; error: string | null } {
  const bytes = new TextEncoder().encode(value).length;
  if (value.trim().length === 0) {
    return { valid: false, bytes, error: "摘要不能为空或纯空白。" };
  }
  if (bytes > MAX_SUMMARY_BYTES) {
    return { valid: false, bytes, error: `摘要超过 ${MAX_SUMMARY_BYTES} 字节上限（当前 ${bytes} 字节）。` };
  }
  return { valid: true, bytes, error: null };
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

function fromProtocolPayload(value: ProtocolCompactionPayload): ParsedCompactionPayload {
  const original = originalTexts(value.original);
  return {
    foldedCount: value.foldedCount,
    summary: value.summary,
    level: value.level,
    coversFromSeq: value.coversFromSeq,
    coversToSeq: value.coversToSeq,
    ...(value.superseded === true ? { superseded: true } : {}),
    ...(value.edited === true ? { edited: true } : {}),
    ...(typeof value.editedAt === "number" ? { editedAt: value.editedAt } : {}),
    ...(original === undefined ? {} : { original }),
  };
}

export function parseCompactionContent(content: string): ParsedCompactionPayload {
  try {
    const value: unknown = JSON.parse(content);
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      const original = originalTexts(record["original"]);
      const level = typeof record["level"] === "number" && record["level"] >= 1 ? Math.floor(record["level"]) : 1;
      const coversFromSeq = typeof record["coversFromSeq"] === "number" && record["coversFromSeq"] >= 0 ? Math.floor(record["coversFromSeq"]) : 0;
      const coversToSeq = typeof record["coversToSeq"] === "number" && record["coversToSeq"] >= 0 ? Math.floor(record["coversToSeq"]) : 0;
      return {
        foldedCount: typeof record["foldedCount"] === "number" ? Math.max(0, record["foldedCount"]) : 0,
        summary: typeof record["summary"] === "string" ? record["summary"] : content,
        level,
        coversFromSeq,
        coversToSeq,
        ...(record["superseded"] === true ? { superseded: true } : {}),
        ...(record["edited"] === true ? { edited: true } : {}),
        ...(typeof record["editedAt"] === "number" ? { editedAt: record["editedAt"] } : {}),
        ...(original === undefined ? {} : { original }),
      };
    }
  } catch {
    // Older or malformed payloads remain readable as plain text.
  }
  return { foldedCount: 0, summary: content, level: 1, coversFromSeq: 0, coversToSeq: 0 };
}

export interface CompactionPartProps {
  content: string;
  sessionId?: string;
  partId?: string;
  streaming?: boolean;
  client?: HibotClient;
  onUpdated?: (partId: string, updatedContent: string) => void;
}

export function CompactionPart({
  content,
  sessionId,
  partId,
  streaming = false,
  client,
  onUpdated,
}: CompactionPartProps): React.JSX.Element {
  const anchorRef = useRef<number | null>(null);
  const [copyLabel, setCopyLabel] = useState("复制");
  const [override, setOverride] = useState<{ forContent: string; payload: ParsedCompactionPayload } | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const activeOverride = override?.forContent === content ? override.payload : null;
  const payload = activeOverride ?? parseCompactionContent(content);
  const originals = payload.original ?? [];
  const canEdit = !streaming && sessionId !== undefined && partId !== undefined && client !== undefined;
  const validation = validateCompactionSummary(draft);

  async function copy(): Promise<void> {
    const copied = await copyText(originals.length > 0 ? originals.join("\n\n") : payload.summary);
    setCopyLabel(copied ? "已复制" : "复制失败");
    setTimeout(() => setCopyLabel("复制"), 1500);
  }

  function startEdit(): void {
    setDraft(payload.summary);
    setSaveError(null);
    setEditing(true);
  }

  function cancelEdit(): void {
    setEditing(false);
    setDraft(payload.summary);
    setSaveError(null);
  }

  async function save(): Promise<void> {
    if (!canEdit || !validation.valid || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await client.updateCompactionSummary(sessionId, partId, draft);
      setOverride({ forContent: content, payload: fromProtocolPayload(updated) });
      setEditing(false);
      onUpdated?.(partId, JSON.stringify(updated));
    } catch (error) {
      setSaveError(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <details
      className={`msg__compaction${payload.superseded ? " msg__compaction--superseded" : ""}`}
      data-testid="compaction-part"
      data-level={payload.level}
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
        {payload.level > 1 ? (
          <span className="msg__compaction-badge" data-testid="compaction-level">
            {`L${payload.level}`}
          </span>
        ) : null}
        {payload.superseded ? (
          <span className="msg__compaction-badge msg__compaction-badge--superseded" data-testid="compaction-superseded">
            已并入
          </span>
        ) : null}
        {payload.edited ? (
          <span className="msg__compaction-badge msg__compaction-badge--edited" data-testid="compaction-edited">
            已编辑
          </span>
        ) : null}
        <span className="msg__compaction-preview" data-testid="compaction-preview">{payload.summary}</span>
      </summary>
      <div className="msg__compaction-content">
        {originals.length > 0 ? (
          <ol className="msg__compaction-originals">
            {originals.map((message, index) => <li key={index}>{message}</li>)}
          </ol>
        ) : (
          <p className="msg__compaction-unavailable">原始消息尚未随压缩记录提供；以下为压缩摘要。</p>
        )}
        {editing ? (
          <div className="msg__compaction-edit-box">
            <textarea
              className="msg__compaction-editor"
              data-testid="compaction-editor"
              aria-label="编辑压缩摘要"
              rows={6}
              value={draft}
              disabled={saving}
              onChange={(event) => setDraft(event.target.value)}
            />
            {validation.error !== null ? (
              <p className="msg__compaction-error" role="alert" data-testid="compaction-validation-error">
                {validation.error}
              </p>
            ) : null}
            {saveError !== null ? (
              <p className="msg__compaction-error" role="alert" data-testid="compaction-save-error">
                {saveError}
              </p>
            ) : null}
            <div className="msg__compaction-actions">
              <button
                type="button"
                className="btn btn--sm"
                data-testid="compaction-save"
                disabled={!validation.valid || saving}
                onClick={() => void save()}
              >
                {saving ? "保存中…" : "保存"}
              </button>
              <button
                type="button"
                className="msg__compaction-copy"
                data-testid="compaction-cancel"
                disabled={saving}
                onClick={cancelEdit}
              >
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            <pre className="msg__compaction-text" data-testid="compaction-text">{payload.summary}</pre>
            <div className="msg__compaction-actions">
              <button type="button" className="msg__compaction-copy" onClick={() => void copy()}>
                {copyLabel}
              </button>
              {canEdit ? (
                <button
                  type="button"
                  className="msg__compaction-copy"
                  data-testid="compaction-edit"
                  onClick={startEdit}
                >
                  编辑
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </details>
  );
}
