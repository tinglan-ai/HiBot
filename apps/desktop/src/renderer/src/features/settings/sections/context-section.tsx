import { useEffect, useState } from "react";
import type { HibotClient, ContextSettings } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";

export function ContextSection({ client }: { client: HibotClient }): React.JSX.Element {
  const [settings, setSettings] = useState<ContextSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void client.getContextSettings().then((next) => {
      if (active) setSettings(next);
    }).catch((reason: unknown) => {
      if (active) setError(errorText(reason));
    });
    return () => { active = false; };
  }, [client]);

  async function toggle(): Promise<void> {
    if (settings === null || saving) return;
    setSaving(true);
    setError(null);
    try {
      setSettings(await client.setContextSettings(!settings.compactionEnabled));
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
    </section>
  );
}
