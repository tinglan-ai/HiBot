import { useEffect, useState } from "react";
import type { UpdateCheckResult, UpdateChannel, UpdateSettings } from "@hibot/protocol";
import type { HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";

/**
 * 三态的呈现。
 *
 * 三件事必须同时说清，缺一句用户就会猜错：
 * 1. 现在是哪个版本（不说的话"有新版"是个没有参照物的说法）；
 * 2. 源上是什么版本、说明写了什么；
 * 3. **这一版只检查、不安装**。把"有新版"画得像"正在下载"，
 *    用户会等一个永远不会来的进度条——本轮的范围就是检查，明说比装得像更诚实。
 */
function ResultView({ result }: { result: UpdateCheckResult }): React.JSX.Element {
  if (result.state === "up-to-date") {
    return (
      <p className="settings__status settings__status--ok" data-testid="update-result">
        已是最新（{result.current}）
      </p>
    );
  }
  if (result.state === "unavailable") {
    return (
      <p className="settings__status settings__status--bad" data-testid="update-result">
        检查不了：{result.reason}
      </p>
    );
  }
  return (
    <div className="settings__hint" data-testid="update-result">
      <p>
        有新版 <strong>{result.version}</strong>（当前 {result.current} ·{" "}
        {result.channel === "beta" ? "内测通道" : "稳定通道"}）
      </p>
      {result.notes === "" ? null : <p>{result.notes}</p>}
      <p data-testid="update-download-url">{result.downloadUrl}</p>
      <p>这一版只做检查：下载与安装还没实现，需要时请手动安装。</p>
    </div>
  );
}

/**
 * 「更新」区（M3 收尾）。
 *
 * 只做检查这一段：填源 → 比版本 → 显示三态。下载、安装、灰度都不在这里，
 * 理由写在交接文档 §3.1 的诚实边界里（未签名产物会被 SmartScreen 拦，本机验不了）。
 */
export function UpdateSection({ client }: { client: HibotClient }): React.JSX.Element {
  const [settings, setSettings] = useState<UpdateSettings | null>(null);
  const [current, setCurrent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await client.getUpdateSettings();
        if (cancelled) return;
        setSettings(loaded.settings);
        setCurrent(loaded.current);
        setError(null);
      } catch (cause) {
        if (!cancelled) setError(errorText(cause));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const save = async (): Promise<void> => {
    if (settings === null) return;
    setSaving(true);
    setNote(null);
    try {
      const saved = await client.saveUpdateSettings(settings);
      setSettings(saved.settings);
      setCurrent(saved.current);
      setNote({ text: "已保存", tone: "ok" });
    } catch (cause) {
      setNote({ text: errorText(cause), tone: "bad" });
    } finally {
      setSaving(false);
    }
  };

  const check = async (): Promise<void> => {
    setChecking(true);
    setNote(null);
    try {
      // 三态都在这里回来（含网络失败），所以不需要 catch 分支区分"检查失败"和"请求失败"
      setResult(await client.checkUpdate());
    } catch (cause) {
      setNote({ text: errorText(cause), tone: "bad" });
    } finally {
      setChecking(false);
    }
  };

  const channels: Array<{ value: UpdateChannel; label: string }> = [
    { value: "stable", label: "稳定版" },
    { value: "beta", label: "内测版" },
  ];

  return (
    <section className="system" aria-labelledby="update-title" data-testid="settings-update">
      <h3 className="system__title" id="update-title">
        更新
      </h3>

      {error === null ? null : (
        <p className="settings__error" role="alert" data-testid="update-error">
          读不到更新设置：{error}
        </p>
      )}

      {settings === null ? null : (
        <>
          <p className="settings__hint" data-testid="update-current">
            当前版本 {current === "" ? "未知" : current}
          </p>

          <label className="settings__field">
            <span className="settings__label">更新源地址</span>
            <input
              className="settings__input"
              data-testid="update-feed-url"
              value={settings.feedUrl}
              placeholder="https://…（留空就不检查）"
              onChange={(event) => setSettings({ ...settings, feedUrl: event.target.value })}
            />
          </label>

          <div className="settings__field-row" role="radiogroup" aria-label="更新通道">
            {channels.map((channel) => (
              <label className="settings__field settings__field--check" key={channel.value}>
                <input
                  type="radio"
                  name="update-channel"
                  data-testid={`update-channel-${channel.value}`}
                  checked={settings.channel === channel.value}
                  onChange={() => setSettings({ ...settings, channel: channel.value })}
                />
                <span>{channel.label}</span>
              </label>
            ))}
          </div>

          <div className="settings__field-row">
            <button
              type="button"
              className="btn btn--sm"
              data-testid="update-save"
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? "保存中…" : "保存"}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              data-testid="update-check"
              disabled={checking}
              onClick={() => void check()}
            >
              {checking ? "检查中…" : "检查更新"}
            </button>
          </div>

          {note === null ? null : (
            <p
              className={`settings__status settings__status--${note.tone}`}
              data-testid="update-note"
            >
              {note.text}
            </p>
          )}

          {result === null ? null : <ResultView result={result} />}
        </>
      )}
    </section>
  );
}
