import { useEffect, useState } from "react";
import type {
  UpdateChannel,
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateSettings,
} from "@hibot/protocol";
import type { HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";

/**
 * 「更新」区（M3 收尾 + 安装那一段）。
 *
 * 四段按用户实际会走的路排：填源 → 检查 → 下载并校验 → 交给安装器。
 * 每一段都只画宿主已经回答过的事实：检查的三态来自 UpdateCheckResult，
 * 下载的三态来自 UpdateDownloadResult，装配结果来自 UpdateApplyResult——
 * 界面自己不推断"应该差不多了"，因为这一步之后应用会真的退出。
 */

/** 默认 GitHub 官方便携版更新源（与 protocol/update.ts 保持一致，不引入运行时依赖）。 */
export const DEFAULT_GITHUB_UPDATE_SETTINGS: UpdateSettings = {
  feedUrl: "https://github.com/tinglan-ai/HiBot/releases/latest/download",
  channel: "stable",
  manifestFile: "latest-portable.yml",
};

/** 字节数给人看：便携压缩包动辄几十 MB，显示 12345678 字节没人读得出来 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 一行通知。tone 只决定颜色，text 原样显示——后端给的中文原因不在这里改写 */
export interface UpdateNotice {
  text: string;
  tone: "ok" | "bad";
}

/**
 * 失败 → 通知文案。
 *
 * 为什么要单独一个函数：宿主回的 detail 已经是一句人话（"更新源不是合法地址…"），
 * 界面上任何一句自己编的"保存失败""检查失败"都会把它盖掉，用户就只剩下猜。
 * 单测直接盯这一条，防止以后有人把 reason 换成固定文案。
 */
export function noteFromError(cause: unknown): UpdateNotice {
  return { text: errorText(cause), tone: "bad" };
}

/**
 * 更新区的纯展示层。
 *
 * 为什么把状态从这一层拿出去：仓库的组件测试跑在 node 里（没有 DOM、不跑 useEffect），
 * 只有"给定 props 就画成这样"的部分能被验。三态与"全部按钮禁用"正是最怕写错的地方，
 * 单独拆出来就能一条一条钉住，而不是靠一套还没装上的 jsdom。
 */
export interface UpdateSectionViewProps {
  /** 宿主报的当前版本；空串 = 还没读到，显示"未知"而不是编一个 */
  current: string;
  /** null = 还没读到设置。此时不画表单：先画空表单再跳成真值是在说假话 */
  settings: UpdateSettings | null;
  /** 读设置的失败原因。与保存失败分开：一个是"打不开"，一个是"存不下" */
  readError: string | null;
  note: UpdateNotice | null;
  saving: boolean;
  checking: boolean;
  result: UpdateCheckResult | null;
  download: UpdateDownloadResult | null;
  downloading: boolean;
  /** 点过「立即重启并更新」，正在等用户确认 */
  confirming: boolean;
  /** 已提交便携版覆盖更新：应用马上退出，此后所有按钮一律禁用 */
  applying: boolean;
  /** 应用更新返回 unavailable 或抛错时的可读原因（不永久锁死，可重试） */
  applyError?: string | null;
  /** 应用更新已启动时宿主返回的状态说明 */
  applyMessage?: string | null;
  onChange(settings: UpdateSettings): void;
  onSave(): void;
  onCheck(): void;
  onDownload(): void;
  onAskApply(): void;
  onCancelApply(): void;
  onApply(): void;
}

/** 下载三态的呈现。rejected 与 unavailable 分开画：一个是"东西不对"，一个是"没拿到" */
function DownloadResult({
  download,
  frozen,
  confirming,
  applying,
  applyError = null,
  applyMessage = null,
  onAskApply,
  onCancelApply,
  onApply,
}: {
  download: UpdateDownloadResult;
  frozen: boolean;
  confirming: boolean;
  applying: boolean;
  applyError?: string | null;
  applyMessage?: string | null;
  onAskApply(): void;
  onCancelApply(): void;
  onApply(): void;
}): React.JSX.Element {
  if (download.state !== "downloaded") {
    const label = download.state === "rejected" ? "拒绝下载" : "下载不了";
    return (
      <p className="settings__status settings__status--bad" data-testid="update-download-result">
        {label}：{download.reason}
      </p>
    );
  }

  return (
    <div className="update__ready" data-testid="update-download-result">
      <p className="settings__status settings__status--ok">
        已下载便携包并校验通过（{formatBytes(download.bytes)}），点下面开始覆盖更新
      </p>
      {/* 落盘路径必须露出来：杀毒软件拦截或自动替换失败时，用户可直接手动解压该 ZIP 覆盖程序目录 */}
      <p className="settings__hint update__path" data-testid="update-download-path">{download.path}</p>
      {confirming ? (
        <div className="bot-confirm" role="alert" data-testid="update-apply-confirm">
          <span>
            现在应用便携版更新 {download.version}？应用会退出并用新版本替换当前程序目录（不启动 Setup.exe），几秒后自动重启；用户数据不会删除。
          </span>
          <span className="bot-confirm__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={onCancelApply}
              disabled={frozen}
              data-testid="update-apply-cancel"
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn--sm"
              onClick={onApply}
              disabled={frozen}
              data-testid="update-apply-ok"
            >
              退出并覆盖更新
            </button>
          </span>
        </div>
      ) : (
        <div className="settings__field-row">
          <button
            type="button"
            className="btn btn--sm"
            onClick={onAskApply}
            disabled={frozen}
            data-testid="update-apply"
          >
            立即重启并更新
          </button>
        </div>
      )}
      {applying ? (
        <p className="settings__status settings__status--ok" data-testid="update-applying">
          {applyMessage && applyMessage !== "" ? applyMessage : "正在准备便携版覆盖更新，应用马上退出并重启…"}
        </p>
      ) : null}
      {applyError === null ? null : (
        <div className="settings__status settings__status--bad" role="alert" data-testid="update-apply-error">
          <p>{applyError}</p>
          <p className="settings__hint">
            可重新点击「立即重启并更新」重试；若仍失败，可手动解压上方 ZIP 覆盖当前程序目录。
          </p>
        </div>
      )}
    </div>
  );
}

/** 检查三态的呈现。三种情况必须各说各的话：把"检查不了"画成"已是最新"是最坏的一种谎 */
function CheckResult({
  result,
  download,
  downloading,
  checking,
  frozen,
  confirming,
  applying,
  applyError = null,
  applyMessage = null,
  onCheck,
  onDownload,
  onAskApply,
  onCancelApply,
  onApply,
}: {
  result: UpdateCheckResult;
  download: UpdateDownloadResult | null;
  downloading: boolean;
  checking: boolean;
  frozen: boolean;
  confirming: boolean;
  applying: boolean;
  applyError?: string | null;
  applyMessage?: string | null;
  onCheck(): void;
  onDownload(): void;
  onAskApply(): void;
  onCancelApply(): void;
  onApply(): void;
}): React.JSX.Element {
  if (result.state === "up-to-date") {
    return (
      <p className="settings__status settings__status--ok" data-testid="update-result">
        已经是最新版（{result.current}）
      </p>
    );
  }

  if (result.state === "unavailable") {
    return (
      <div data-testid="update-result">
        {/* 原因原文照放：宿主已经把它写成中文了（"更新源返回 HTTP 404"、"还没填更新源…"） */}
        <p className="settings__status settings__status--bad">检查不了：{result.reason}</p>
        <div className="settings__field-row">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={onCheck}
            disabled={checking || frozen}
            data-testid="update-retry"
          >
            {checking ? "检查中…" : "再试一次"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="update-result">
      <p>
        有新版 <strong>{result.version}</strong>（当前 {result.current} ·{" "}
        {result.channel === "beta" ? "内测通道" : "稳定通道"}
        {typeof result.size === "number" ? ` · ${formatBytes(result.size)}` : ""}）
      </p>
      {/* 更新说明是纯文本，换行要原样保留：那是作者写的分段，压成一行会读成一长句 */}
      {result.notes === "" ? null : <p className="update__notes">{result.notes}</p>}
      {/* 源地址露出来：内网源填错一位时，用户要看着它去对 nginx 的目录 */}
      <p className="settings__hint update__path" data-testid="update-download-url">
        {result.downloadUrl}
      </p>
      <div className="settings__field-row">
        <button
          type="button"
          className="btn btn--sm"
          data-testid="update-download"
          disabled={downloading || frozen}
          onClick={onDownload}
        >
          {/* 已经下好了就改叫「重新下载」：还给一个"下载"按钮，等于诱人再拉一遍几十 MB */}
          {downloading ? "正在下载…" : download?.state === "downloaded" ? "重新下载" : "下载"}
        </button>
      </div>
      {/*
        下载可能要几分钟，而宿主没有进度事件。所以这里只有"正在下载…"与禁用，
        **不做假进度条**：一个自己猜的百分比比一条诚实的等待文案更坏。
      */}
      {downloading ? (
        <p className="settings__hint" data-testid="update-downloading">
          便携版压缩包较大时可能要好几分钟，这期间别关应用。
        </p>
      ) : null}
      {download === null ? null : (
        <DownloadResult
          download={download}
          frozen={frozen}
          confirming={confirming}
          applying={applying}
          applyError={applyError}
          applyMessage={applyMessage}
          onAskApply={onAskApply}
          onCancelApply={onCancelApply}
          onApply={onApply}
        />
      )}
    </div>
  );
}

export function UpdateSectionView({
  current,
  settings,
  readError,
  note,
  saving,
  checking,
  result,
  download,
  downloading,
  confirming,
  applying,
  applyError = null,
  applyMessage = null,
  onChange,
  onSave,
  onCheck,
  onDownload,
  onAskApply,
  onCancelApply,
  onApply,
}: UpdateSectionViewProps): React.JSX.Element {
  // 已提交安装 → 冻住整区。这一下点下去应用真的要退出，不能再让用户点"保存"或"再检查一次"
  const frozen = applying;
  const channels: Array<{ value: UpdateChannel; label: string }> = [
    { value: "stable", label: "稳定版" },
    { value: "beta", label: "内测版" },
  ];

  return (
    <section className="system" aria-labelledby="update-title" data-testid="settings-update">
      <h3 className="system__title" id="update-title">
        更新
      </h3>

      {readError === null ? null : (
        <p className="settings__error" role="alert" data-testid="update-error">
          读不到更新设置：{readError}
        </p>
      )}

      {settings === null ? null : (
        <>
          <p className="settings__hint" data-testid="update-current">
            当前版本 {current === "" ? "未知" : current}
          </p>

          <label className="settings__field">
            <span className="settings__label">更新源</span>
            <div className="settings__field-row">
              <input
                className="settings__input"
                data-testid="update-feed-url"
                value={settings.feedUrl}
                placeholder={DEFAULT_GITHUB_UPDATE_SETTINGS.feedUrl}
                spellCheck={false}
                autoComplete="off"
                disabled={frozen}
                onChange={(event) => onChange({ ...settings, feedUrl: event.target.value })}
              />
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-testid="update-reset-default"
                disabled={frozen}
                onClick={() => onChange({ ...DEFAULT_GITHUB_UPDATE_SETTINGS })}
              >
                恢复默认 GitHub 源
              </button>
            </div>
            <span className="settings__hint">默认 GitHub 官方便携版源；也可填公司内网源，留空则关闭自动更新</span>
          </label>

          <label className="settings__field">
            <span className="settings__label">清单文件名</span>
            <input
              className="settings__input"
              data-testid="update-manifest-file"
              value={settings.manifestFile ?? ""}
              placeholder={DEFAULT_GITHUB_UPDATE_SETTINGS.manifestFile}
              spellCheck={false}
              autoComplete="off"
              disabled={frozen}
              onChange={(event) => {
                const next = event.target.value;
                onChange(next === "" ? { feedUrl: settings.feedUrl, channel: settings.channel } : { ...settings, manifestFile: next });
              }}
            />
            <span className="settings__hint">留空默认读取 latest-portable.yml</span>
          </label>

          <div className="settings__field">
            <span className="settings__label">通道</span>
            <div className="settings__field-row" role="radiogroup" aria-label="更新通道">
              {channels.map((channel) => (
                <label className="settings__field settings__field--check" key={channel.value}>
                  <input
                    type="radio"
                    className="settings__checkbox"
                    name="update-channel"
                    data-testid={`update-channel-${channel.value}`}
                    checked={settings.channel === channel.value}
                    disabled={frozen}
                    onChange={() => onChange({ ...settings, channel: channel.value })}
                  />
                  <span>{channel.label}</span>
                </label>
              ))}
              <span className="settings__hint">内测版只发内网</span>
            </div>
          </div>

          <div className="settings__field-row">
            <button
              type="button"
              className="btn btn--sm"
              data-testid="update-save"
              disabled={saving || frozen}
              onClick={onSave}
            >
              {saving ? "保存中…" : "保存"}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              data-testid="update-check"
              disabled={checking || frozen}
              onClick={onCheck}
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

          {result === null ? null : (
            <CheckResult
              result={result}
              download={download}
              downloading={downloading}
              checking={checking}
              frozen={frozen}
              confirming={confirming}
              applying={applying}
              applyError={applyError}
              applyMessage={applyMessage}
              onCheck={onCheck}
              onDownload={onDownload}
              onAskApply={onAskApply}
              onCancelApply={onCancelApply}
              onApply={onApply}
            />
          )}
        </>
      )}
    </section>
  );
}

/**
 * 「更新」区的状态层。
 *
 * 只有它碰网络：读设置、保存、检查、下载、安装。所有失败都落成一句 note，
 * 而且那句 note 里放的是宿主给的原因原文（见 noteFromError）。
 */
export function UpdateSection({ client }: { client: HibotClient }): React.JSX.Element {
  const [settings, setSettings] = useState<UpdateSettings | null>(null);
  const [current, setCurrent] = useState("");
  const [readError, setReadError] = useState<string | null>(null);
  const [note, setNote] = useState<UpdateNotice | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [download, setDownload] = useState<UpdateDownloadResult | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyMessage, setApplyMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await client.getUpdateSettings();
        if (cancelled) return;
        setSettings(loaded.settings);
        setCurrent(loaded.current);
        setReadError(null);
      } catch (cause) {
        if (!cancelled) setReadError(errorText(cause));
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
      setNote(noteFromError(cause));
    } finally {
      setSaving(false);
    }
  };

  const check = async (): Promise<void> => {
    setChecking(true);
    setNote(null);
    // 重新检查就作废上一次的下载结果：把"上一版已下载"挂在"这一版有更新"下面会误导
    setDownload(null);
    setConfirming(false);
    try {
      // 三态都在这里回来（含网络失败），所以不需要区分"检查失败"和"请求失败"
      setResult(await client.checkUpdate());
    } catch (cause) {
      setNote(noteFromError(cause));
    } finally {
      setChecking(false);
    }
  };

  const runDownload = async (): Promise<void> => {
    setDownloading(true);
    setNote(null);
    setApplyError(null);
    setConfirming(false);
    try {
      setDownload(await client.downloadUpdate());
    } catch (cause) {
      setNote(noteFromError(cause));
    } finally {
      setDownloading(false);
    }
  };

  /** 便携版覆盖更新。成功就冻住整区：应用很快退出并重启，界面不能再受理任何操作 */
  const runApply = async (): Promise<void> => {
    setConfirming(false);
    setApplying(true);
    setNote(null);
    setApplyError(null);
    setApplyMessage(null);
    try {
      const outcome = await client.applyUpdate();
      if (outcome.state === "unavailable") {
        // 没更新成：恢复可操作，原因照原文给（非便携目录、包校验失败等）
        setApplying(false);
        setApplyError(outcome.reason);
        return;
      }
      setApplyMessage(outcome.message);
    } catch (cause) {
      setApplying(false);
      setApplyError(errorText(cause));
    }
  };

  return (
    <UpdateSectionView
      current={current}
      settings={settings}
      readError={readError}
      note={note}
      saving={saving}
      checking={checking}
      result={result}
      download={download}
      downloading={downloading}
      confirming={confirming}
      applying={applying}
      applyError={applyError}
      applyMessage={applyMessage}
      onChange={setSettings}
      onSave={() => void save()}
      onCheck={() => void check()}
      onDownload={() => void runDownload()}
      onAskApply={() => {
        setNote(null);
        setApplyError(null);
        setConfirming(true);
      }}
      onCancelApply={() => setConfirming(false)}
      onApply={() => void runApply()}
    />
  );
}
