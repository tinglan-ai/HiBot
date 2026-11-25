import { useCallback, useEffect, useState } from "react";
import { ErrorState } from "../../../components/feedback.js";
import type { HibotClient, ImageSettings } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import {
  DEFAULT_IMAGE_SIZE,
  IMAGE_SIZES,
  keyLabel,
  validateImageForm,
  type ImageFormErrors,
  type ImageFormValues,
} from "../../../lib/settings.js";

/**
 * 磁盘占用的人话。
 *
 * 不用 KB 打头：一张图就 2MB 上下，KB 那三位数是噪音。
 * 0 就是 0（不是 "0.0MB"），让人一眼看出"还没画过"。
 */
function formatMB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0MB";
  const mb = bytes / (1024 * 1024);
  return (mb < 10 ? mb.toFixed(1) : String(Math.round(mb))) + "MB";
}

/** 还没读到配置时的空表单。密钥永远从空开始：明文不回显，留空 = 不改 */
const EMPTY_FORM: ImageFormValues = {
  baseURL: "",
  model: "",
  size: DEFAULT_IMAGE_SIZE,
  apiKey: "",
};

/**
 * 「生图」区（M4）。
 *
 * 为什么要单独一段：生图走的是**另一个网关**（别的地址、别的模型名、按张计费），
 * 和上面那套对话网关是两份配置。混进网关表单里的话，用户会以为改一个就改了另一个。
 *
 * 状态自己拉，不往 SettingsPanel 抬 —— 与权限/策略/系统那几段同一个做法：
 * 整个应用只有这一处读写生图配置，抬上去只会给面板加一堆互不相干的 state。
 */
export function ImageSection({ client }: { client: HibotClient }): React.JSX.Element {
  // null = 还没拉到。它与"读失败"必须分开：把失败画成"没配置"是在说假话
  const [settings, setSettings] = useState<ImageSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<ImageFormValues>(EMPTY_FORM);
  // 校验每帧现算，但红字等用户动过手再出：一打开就满屏报错太凶
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  /**
   * 图片占了多少盘。null = 还没读到（**不画成 0**：那是三个假数字里最气人的一种）。
   * 读失败也保持 null：这段是"看得见才去清"的提示，拿不到就不显示，不弹红字打扰用户。
   */
  const [storage, setStorage] = useState<{ count: number; bytes: number } | null>(null);
  const [pruning, setPruning] = useState(false);
  const [pruneNote, setPruneNote] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await client.getImageSettings();
      setSettings(next);
      // 回填时 apiKey 留空：宿主只会回尾号，明文永远不出宿主进程
      setForm({ baseURL: next.baseURL, model: next.model, size: next.size, apiKey: "" });
      setDirty(false);
    } catch (error) {
      // 只记错误，不把表单画成"没配置"：那会让用户以为自己的配置被删了（假空态）
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadStorage = useCallback(async (): Promise<void> => {
    try {
      const next = await client.getImageStorage();
      setStorage({ count: next.count, bytes: next.bytes });
    } catch {
      // 读不到就不显示这一段：拿一个猜出来的数字去催用户清理，比不显示更糟
      setStorage(null);
    }
  }, [client]);

  useEffect(() => {
    void loadStorage();
  }, [loadStorage]);

  async function prune(): Promise<void> {
    setPruning(true);
    setPruneNote(null);
    try {
      const result = await client.pruneImages();
      setPruneNote(
        result.deleted === 0
          ? "没有可清理的图（还在用的都不会删）。"
          : "清理了 " + result.deleted + " 张，释放 " + formatMB(result.freedBytes) + "。",
      );
      await loadStorage();
    } catch (error) {
      setPruneNote(errorText(error));
    } finally {
      setPruning(false);
    }
  }

  const check = validateImageForm(form);
  const errors: ImageFormErrors = check.ok ? {} : check.errors;

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateImageForm(form);
    if (!result.ok) {
      setDirty(true);
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const saved = await client.saveImageSettings(result.payload);
      setSettings(saved);
      // 用回包回填：尾号是宿主刚算出来的那份，密钥输入框清空（"留空 = 不改"重新成立）
      setForm({ baseURL: saved.baseURL, model: saved.model, size: saved.size, apiKey: "" });
      setDirty(false);
      setStatus({ text: "已保存", tone: "ok" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="system" aria-labelledby="image-settings-title" data-testid="settings-image">
      <h3 className="system__title" id="image-settings-title">
        生图
      </h3>

      {/* 一进来就说清"这是另一个网关"：用户最容易搞混的就是"改了这里会不会影响聊天" */}
      <p className="settings__hint">
        生图走的是另一个网关，与上面的对话网关分开配：填错了只影响出图，不影响聊天。
        配好之后，Bot 生成的图片会直接显示在对话里。
      </p>

      {loadError !== null ? (
        <ErrorState
          title="没能读到生图配置"
          detail={loadError}
          onRetry={() => void load()}
          retrying={loading}
          testId="settings-image-error"
          retryTestId="settings-image-retry"
        />
      ) : settings === null ? (
        <p className="settings__hint" data-testid="settings-image-loading">
          正在读取生图配置…
        </p>
      ) : (
        <>
          <p className="settings__hint" data-testid="settings-image-state">
            {settings.configured
              ? "当前已配置。下面改完点「保存生图设置」才生效。"
              : "还没配好：填好下面几项并保存，Bot 才能出图。"}
          </p>

          <label className="settings__field">
            <span className="settings__label">地址</span>
            <input
              className="settings__input"
              spellCheck={false}
              autoComplete="off"
              placeholder="https://api.inai.top/v1"
              value={form.baseURL}
              disabled={busy}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, baseURL: event.target.value }));
              }}
              data-testid="settings-image-baseurl"
            />
            {dirty && errors.baseURL !== undefined ? (
              <span className="settings__error">{errors.baseURL}</span>
            ) : null}
          </label>

          <label className="settings__field">
            <span className="settings__label">模型名</span>
            <input
              className="settings__input"
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 gpt-image-2.6-sunburst"
              value={form.model}
              disabled={busy}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, model: event.target.value }));
              }}
              data-testid="settings-image-model"
            />
            {dirty && errors.model !== undefined ? <span className="settings__error">{errors.model}</span> : null}
          </label>

          {/*
            尺寸三选一：直接复用外观区的分段控件（同一套凹槽 + 滑块材质）。
            另写一份只会走出第二种"选中"观感，而且两处的键盘与读屏语义还得各维护一次。
          */}
          <div className="settings__field">
            <span className="settings__label" id="image-size-label">
              尺寸
            </span>
            <div className="appearance__segments" role="group" aria-labelledby="image-size-label">
              {IMAGE_SIZES.map((size) => (
                <button
                  key={size.id}
                  type="button"
                  className="appearance__segment"
                  aria-pressed={form.size === size.id}
                  disabled={busy}
                  onClick={() => {
                    setDirty(true);
                    setForm((f) => ({ ...f, size: size.id }));
                  }}
                  data-testid={`settings-image-size-${size.id}`}
                >
                  {size.label}
                </button>
              ))}
            </div>
            <span className="settings__hint">
              这是**请求值**：有的网关会忽略它（实测请求 1K 回来 1254×1254、请求 2K 回来 1312×1199），
              实际尺寸以生成出来的图为准。越大通常越贵，1K 一般够看。
            </span>
          </div>

          <label className="settings__field">
            <span className="settings__label">密钥</span>
            <input
              className="settings__input"
              type="password"
              spellCheck={false}
              autoComplete="new-password"
              placeholder="留空表示不修改"
              value={form.apiKey}
              disabled={busy}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, apiKey: event.target.value }));
              }}
              data-testid="settings-image-apikey"
            />
            <span className="settings__hint" data-testid="settings-image-key">
              {keyLabel(settings.keyTail)}
            </span>
          </label>

          <div className="settings__field-row">
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => void save()}
              disabled={!check.ok || busy}
              data-testid="settings-image-save"
            >
              保存生图设置
            </button>
            <span
              className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
              role="status"
              data-testid="settings-image-status"
            >
              {status?.text ?? ""}
            </span>
          </div>
        </>
      )}

      {/*
        图片存储：内容寻址的图一旦落盘就没人会删它（会话删了、图重画了，旧文件还在）。
        数字显示出来、清理做成一次显式点击——不自动删，因为"我现在不用这张"和
        "我以后还要看这张"只有用户知道。
      */}
      {storage === null ? null : (
        <div className="settings__field" data-testid="settings-image-storage">
          <span className="settings__label">已生成的图片</span>
          <div className="settings__field-row">
            <span className="settings__hint" data-testid="settings-image-storage-text">
              {storage.count} 张 · {formatMB(storage.bytes)}
            </span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void prune()}
              disabled={pruning || storage.count === 0}
              data-testid="settings-image-prune"
            >
              {pruning ? "清理中…" : "清理未使用的图片"}
            </button>
          </div>
          <span className="settings__hint">
            只删**没有被任何对话引用**的图；还在消息里的图不会动。刚生成的图有一小时保护期。
          </span>
          {pruneNote === null ? null : (
            <span className="settings__status settings__status--ok" role="status" data-testid="settings-image-prune-note">
              {pruneNote}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
