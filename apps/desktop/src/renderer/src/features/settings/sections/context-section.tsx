import { useEffect, useState } from "react";
import type { HibotClient, ContextSettings } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";

export const DEFAULT_ARTIFACT_RETENTION_DAYS = 30;
export const MIN_ARTIFACT_RETENTION_DAYS = 1;
export const MAX_ARTIFACT_RETENTION_DAYS = 3650;

export function validateArtifactRetentionDays(raw: string): {
  valid: boolean;
  value: number | null;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (trimmed === "" || !/^\d+$/.test(trimmed)) {
    return { valid: false, value: null, error: `请输入 ${MIN_ARTIFACT_RETENTION_DAYS}–${MAX_ARTIFACT_RETENTION_DAYS} 之间的整数天数。` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_ARTIFACT_RETENTION_DAYS || parsed > MAX_ARTIFACT_RETENTION_DAYS) {
    return { valid: false, value: null, error: `保留期需在 ${MIN_ARTIFACT_RETENTION_DAYS}–${MAX_ARTIFACT_RETENTION_DAYS} 天之间。` };
  }
  return { valid: true, value: parsed, error: null };
}

export function ContextSection({ client }: { client: HibotClient }): React.JSX.Element {
  const [settings, setSettings] = useState<ContextSettings | null>(null);
  const [retentionDraft, setRetentionDraft] = useState(String(DEFAULT_ARTIFACT_RETENTION_DAYS));
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const validation = validateArtifactRetentionDays(retentionDraft);

  useEffect(() => {
    let active = true;
    void client.getContextSettings().then((next) => {
      if (!active) return;
      setSettings(next);
      setRetentionDraft(String(next.artifactRetentionDays));
    }).catch((reason: unknown) => {
      if (active) setError(errorText(reason));
    });
    return () => { active = false; };
  }, [client]);

  async function toggle(): Promise<void> {
    if (settings === null || saving) return;
    setSaving(true);
    setError(null);
    setSavedNote(null);
    try {
      const next = await client.setContextSettings({ compactionEnabled: !settings.compactionEnabled });
      setSettings(next);
      setRetentionDraft(String(next.artifactRetentionDays));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  }

  async function saveRetention(): Promise<void> {
    if (settings === null || saving || !validation.valid || validation.value === null) return;
    setSaving(true);
    setError(null);
    setSavedNote(null);
    try {
      const next = await client.setContextSettings({ artifactRetentionDays: validation.value });
      setSettings(next);
      setRetentionDraft(String(next.artifactRetentionDays));
      setSavedNote(`已保存：${next.artifactRetentionDays} 天`);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="context-settings" aria-labelledby="settings-context-title" data-testid="settings-context">
      <h3 className="appearance__title" id="settings-context-title">上下文</h3>
      <p className="settings__intro">长对话接近模型窗口时，自动压缩较早消息，保留最近内容继续对话。</p>
      {error !== null ? <p className="settings__status settings__status--bad" role="alert">{error}</p> : null}
      <label className="settings__toggle-row">
        <span>
          <strong>自动压缩上下文</strong>
          <small>{settings?.compactionEnabled === false ? "关闭后长对话到上限会报错" : "默认开启，压缩摘要会显示在对话中"}</small>
        </span>
        <input
          type="checkbox"
          className="settings__checkbox"
          checked={settings?.compactionEnabled ?? true}
          disabled={settings === null || saving}
          onChange={() => void toggle()}
          aria-label="自动压缩上下文"
        />
      </label>
      <div className="settings__field">
        <span className="settings__label">任务产物保留期</span>
        <div className="settings__field-row">
          <input
            type="number"
            min={MIN_ARTIFACT_RETENTION_DAYS}
            max={MAX_ARTIFACT_RETENTION_DAYS}
            step={1}
            className="settings__input"
            data-testid="artifact-retention-days"
            aria-label="任务产物保留期（天）"
            value={retentionDraft}
            disabled={settings === null || saving}
            onChange={(event) => {
              setRetentionDraft(event.target.value);
              setSavedNote(null);
            }}
          />
          <span className="settings__hint">天</span>
          <button
            type="button"
            className="btn btn--sm"
            data-testid="artifact-retention-save"
            disabled={settings === null || saving || !validation.valid}
            onClick={() => void saveRetention()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
        <span className="settings__hint">只标记过期记录，不删除磁盘文件。</span>
        {validation.error !== null ? (
          <p className="settings__error" role="alert" data-testid="artifact-retention-error">
            {validation.error}
          </p>
        ) : null}
        {savedNote !== null ? (
          <p className="settings__status settings__status--ok" data-testid="artifact-retention-saved">
            {savedNote}
          </p>
        ) : null}
      </div>
    </section>
  );
}
