import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type {
  ProviderList,
  ProviderSettings,
  SaveProviderInput,
} from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import {
  type ModelFormErrors,
  type ModelFormValues,
  keyLabel,
  validateModelForm,
} from "../../../lib/settings.js";
import { errorText } from "../../../lib/error.js";
import { type MotionPreference } from "../../../lib/motion.js";
import {
  currentBridge,
  loadPrefs,
  savePrefs,
  type UiPrefs,
  type UiPrefsState,
} from "../../../lib/prefs.js";
import {
  THEME_ACCENTS,
  THEME_MODES,
  getTheme,
  setTheme,
  subscribeTheme,
} from "../../../lib/theme.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { ModelNameField } from "./model-name-field.js";

/**
 * 模型接入设置。
 *
 * 宿主那三个接口只吐"配没配"和密钥尾号，所以面板里任何地方都不出现明文——
 * 包括输入框：打开就留空，敲进去的那一次保存完也立刻清掉。
 */
export function SettingsPanel({
  client,
  motion,
  onMotionChange,
  onClose,
  onSaved,
}: {
  client: HibotClient;
  /** 动效偏好。状态放在 App：它要在应用启动时就落到 <html>，不能等设置面板打开 */
  motion: MotionPreference;
  onMotionChange: (next: MotionPreference) => void;
  onClose: () => void;
  /** 保存成功后通知主界面刷新"配没配"，首屏引导要跟着变 */
  onSaved: () => void;
}): React.JSX.Element {
  // null = 还没拉到。空数组 = 一个网关都没有，两者不能混：还没拉到就说"没配过"是在说假话
  const [providers, setProviders] = useState<ProviderList | null>(null);
  // 在编辑哪一个网关；null = 正在新增。第一个网关保存后自动成为默认网关
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ModelFormValues & { name: string }>({
    name: "",
    baseURL: "",
    model: "",
    apiKey: "",
  });
  // undefined = 还没拉到配置，null = 宿主明确说没有密钥。合成一个值会让面板刚打开就说假话
  const [keyTail, setKeyTail] = useState<string | null | undefined>(undefined);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);
  // 校验每帧现算，但红字等用户动过手再出：一打开就满屏报错太凶
  const [dirty, setDirty] = useState(false);
  // 删网关不可撤销（密钥文件跟着删），所以点一下还得再问一次
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  // 主题状态的唯一来源是 lib/theme.ts 的 store：面板只读它、写它，不自己留一份副本，
  // 否则将来的命令面板改了主题，这里会显示上一个值。
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);

  /** 把某个网关填进表单。apiKey 永远留空：明文不回显，留空就是"不改" */
  const editProvider = useCallback((provider: ProviderSettings | null) => {
    setDirty(false);
    setConfirmDeleteId(null);
    setEditingId(provider?.id ?? null);
    setKeyTail(provider?.keyTail ?? null);
    setForm({
      name: provider?.name ?? "",
      baseURL: provider?.baseURL ?? "",
      model: provider?.model ?? "",
      apiKey: "",
    });
  }, []);

  const reloadProviders = useCallback(async (): Promise<ProviderList> => {
    const list = await client.listProviders();
    setProviders(list);
    return list;
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await client.listProviders();
        if (cancelled) return;
        setProviders(list);
        // 打开时选中默认网关：用户多半是来改它，而不是来新建的。
        // 一条都没有时不要碰表单：用户可能已经开始填第一个网关，异步返回的"重置成空"
        // 会把他刚敲的名字/地址/密钥全部抹掉，保存按钮一直是灰的。
        if (list.providers.length > 0) {
          editProvider(list.providers.find((p) => p.isDefault) ?? list.providers[0] ?? null);
        }
      } catch (error) {
        if (!cancelled) setStatus({ text: errorText(error), tone: "bad" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, editProvider]);

  const check = validateModelForm({ baseURL: form.baseURL, model: form.model, apiKey: form.apiKey });
  const errors: ModelFormErrors = check.ok ? {} : check.errors;
  // 名字不进 validateModelForm：那是"网关地址/模型名/密钥"那套老规则，名字是新字段
  const trimmedName = form.name.trim();
  const nameError =
    trimmedName === "" ? "给网关起个名字，方便在 Bot 设置里挑" : trimmedName.length > 40 ? "名字最多 40 字" : null;

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateModelForm({ baseURL: form.baseURL, model: form.model, apiKey: form.apiKey });
    if (!result.ok || trimmedName === "" || trimmedName.length > 40) {
      setDirty(true);
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const input: SaveProviderInput = {
        name: trimmedName,
        baseURL: result.payload.baseURL,
        model: result.payload.model,
        ...(result.payload.apiKey === undefined ? {} : { apiKey: result.payload.apiKey }),
      };
      const saved =
        editingId === null
          ? await client.createProvider(input)
          : await client.updateProvider(editingId, input);
      const list = await reloadProviders();
      // 用列表里那份填表单：它带着 isDefault 与最新的尾号，保存后不该还显示"新建"
      editProvider(list.providers.find((p) => p.id === saved.id) ?? saved);
      setStatus({ text: editingId === null ? "已添加网关" : "已保存", tone: "ok" });
      onSaved();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  // 测的是宿主里已保存的那份配置：还没保存的新网关没有 id，测出来会和眼前看到的不是一回事
  async function test(): Promise<void> {
    if (editingId === null) return;
    setBusy(true);
    try {
      const result = await client.testProvider(editingId);
      // HIB-124：延迟是"网关慢"与"网关不通"的分界，和结论一起给
      const latency = result.latencyMs === undefined ? "" : ` · 延迟 ${result.latencyMs} ms`;
      setStatus({ text: `${result.message}${latency}`, tone: result.ok ? "ok" : "bad" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /** 设默认：新 Bot、以及没单独挑网关的 Bot 都用它。不用再去每个 Bot 设置里改一遍 */
  async function makeDefault(providerId: string): Promise<void> {
    setBusy(true);
    try {
      setProviders(await client.setDefaultProvider(providerId));
      setStatus({ text: "已设为默认网关", tone: "ok" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  async function removeProvider(providerId: string): Promise<void> {
    setBusy(true);
    try {
      await client.removeProvider(providerId);
      const list = await reloadProviders();
      setConfirmDeleteId(null);
      // 删掉的正是表单里那个：切到默认网关，否则再点保存会把已删的网关写回来
      if (editingId === providerId) editProvider(list.providers.find((p) => p.isDefault) ?? list.providers[0] ?? null);
      setStatus({ text: "网关已删除", tone: "ok" });
      onSaved();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings" data-testid="settings-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--providers"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        data-testid="settings-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        {/* 网关多了以后内容会比一屏高：内容自己滚，动作条永远留在底部（否则会盖住最后一行） */}
        <div className="settings__scroll">
          <h2 className="settings__title" id="settings-title">
            设置
          </h2>
          <p className="settings__intro">
            可以接多个网关，每个 Bot 在「Bot 设置」里挑一个。密钥只存在这台机器上，界面只会回显尾号。
          </p>

          <div className="providers__head">
            <span className="settings__label">网关</span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => editProvider(null)}
              disabled={busy}
              data-testid="settings-provider-add"
            >
              + 新网关
            </button>
          </div>

          {providers === null ? (
            <p className="settings__hint">正在读取网关…</p>
          ) : providers.providers.length === 0 ? (
            <p className="settings__hint">还没有网关。填一个地址和密钥，第一个会自动成为默认网关。</p>
          ) : (
            <div className="providers" data-testid="settings-providers">
              {providers.providers.map((provider) => (
                <div className="provider-row" key={provider.id} data-testid="settings-provider">
                  <div className="provider-row__main">
                    <span className="provider-row__name">
                      {provider.name}
                      {provider.isDefault ? <span className="provider-row__badge">默认</span> : null}
                    </span>
                    {/* 行里只放"这个网关是谁、能不能用"：地址太长，塞进来会把尾号挤掉，放到悬停提示里 */}
                    <span className="provider-row__meta" title={provider.baseURL}>
                      {provider.model} · {provider.keyTail === null ? "未配置密钥" : `密钥 …${provider.keyTail}`}
                    </span>
                  </div>
                  <div className="provider-row__actions">
                    {provider.isDefault ? null : (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => void makeDefault(provider.id)}
                        disabled={busy}
                        data-testid="settings-provider-default"
                      >
                        设为默认
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => editProvider(provider)}
                      disabled={busy}
                      data-testid="settings-provider-edit"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => setConfirmDeleteId(provider.id)}
                      disabled={busy}
                      data-testid="settings-provider-delete"
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {confirmDeleteId === null ? null : (
            <div className="bot-confirm" role="alert" data-testid="settings-provider-delete-confirm">
              <span>
                删除「
                {providers?.providers.find((p) => p.id === confirmDeleteId)?.name ?? "这个网关"}
                」？用它的 Bot 会回到默认网关。
              </span>
              <span className="bot-confirm__actions">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setConfirmDeleteId(null)}
                  disabled={busy}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void removeProvider(confirmDeleteId)}
                  disabled={busy}
                  data-testid="settings-provider-delete-ok"
                >
                  删除
                </button>
              </span>
            </div>
          )}

          <p className="provider-form__title">
            {editingId === null ? "新增网关" : `编辑网关：${form.name || "未命名"}`}
          </p>

          <label className="settings__field">
            <span className="settings__label">名字</span>
            <input
              className="settings__input"
              maxLength={40}
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 公司网关、便宜模型"
              value={form.name}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, name: event.target.value }));
              }}
              data-testid="settings-provider-name"
            />
            {dirty && nameError !== null ? <span className="settings__error">{nameError}</span> : null}
          </label>

          <label className="settings__field">
            <span className="settings__label">网关地址</span>
            <input
              className="settings__input"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              placeholder="https://your-gateway.example.com/v1"
              value={form.baseURL}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, baseURL: event.target.value }));
              }}
              data-testid="settings-baseurl"
            />
            {dirty && errors.baseURL ? <span className="settings__error">{errors.baseURL}</span> : null}
          </label>

          <ModelNameField
            client={client}
            providerId={editingId}
            label="模型名"
            placeholder="例如 deepseek-v3.2"
            value={form.model}
            onChange={(next) => {
              setDirty(true);
              setForm((f) => ({ ...f, model: next }));
            }}
            // 未保存的新网关还没有 id：清单接口只能按已保存的配置拉
            disabled={busy}
            disabledHint="先保存这个网关，再获取模型列表"
            fieldError={dirty ? (errors.model ?? null) : null}
            testId="settings-model"
          />

          <label className="settings__field">
            <span className="settings__label">API Key</span>
            <input
              className="settings__input"
              type="password"
              spellCheck={false}
              autoComplete="new-password"
              placeholder="留空表示不修改"
              value={form.apiKey}
              onChange={(event) => {
                setDirty(true);
                setForm((f) => ({ ...f, apiKey: event.target.value }));
              }}
              data-testid="settings-apikey"
            />
            {keyTail === undefined ? null : (
              <span className="settings__hint" data-testid="settings-key">
                {keyLabel(keyTail)}
              </span>
            )}
          </label>

          {/*
            外观（M2-HIB-101/102）：独立一段。
            它不是网关的一部分——网关是"怎么连模型"，这里是"界面长什么样"，
            混在表单里会让人以为不改网关就不该动它。
          */}
          <section className="appearance" aria-labelledby="appearance-title">
            <h3 className="appearance__title" id="appearance-title">
              外观
            </h3>

            <div className="appearance__group">
              <span className="appearance__label" id="appearance-mode-label">
                主题
              </span>
              {/*
                分段控件而不是下拉框：三选一，平铺出来一眼看到全部选项，少一次点击。
                按钮自带键盘语义（Tab 可达、Enter/空格触发），aria-pressed 让读屏念出当前值。
              */}
              <div className="appearance__segments" role="group" aria-labelledby="appearance-mode-label">
                {THEME_MODES.map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    className="appearance__segment"
                    aria-pressed={theme.mode === mode.id}
                    onClick={() => setTheme({ mode: mode.id })}
                    data-testid={`theme-mode-${mode.id}`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="appearance__group">
              <span className="appearance__label" id="appearance-accent-label">
                主题色
              </span>
              <div className="appearance__accents" role="group" aria-labelledby="appearance-accent-label">
                {THEME_ACCENTS.map((accent) => (
                  <button
                    key={accent.id}
                    type="button"
                    className="accent-swatch"
                    /*
                     * 色块里只有颜色，没有文字：可访问名字必须由 aria-label 提供，
                     * 否则读屏只会念"按钮"。名字统一由 lib/theme.ts 给，不在这里再抄一遍。
                     */
                    aria-label={`主题色：${accent.label}`}
                    title={accent.label}
                    aria-pressed={theme.accent === accent.id}
                    data-accent-swatch={accent.id}
                    onClick={() => setTheme({ accent: accent.id })}
                    data-testid={`accent-${accent.id}`}
                  />
                ))}
              </div>
            </div>

            {/*
              动效开关（HIB-129）。
              语义是"取或"：系统开了减少动效，或者这里勾上，任一成立就不动。
              所以它不显示"系统当前是什么"——那个由操作系统决定，勾掉这里也不该假装能覆盖系统。
              它归外观：和主题一样是"这台机器上的界面偏好"，不该散在网关表单末尾。
            */}
            <label className="settings__field settings__field--check">
              <input
                type="checkbox"
                className="settings__checkbox"
                checked={motion === "reduced"}
                onChange={(event) => onMotionChange(event.target.checked ? "reduced" : "system")}
                data-testid="settings-reduced-motion"
              />
              <span>
                <span className="settings__label">减少动效</span>
                <span className="settings__hint">
                  关掉面板展开、光标闪烁这类动画。系统里已经开启"减少动态效果"时同样生效。
                </span>
              </span>
            </label>
          </section>

          <SystemSection />
        </div>

        <div className="settings__actions">
          {/*
            状态行放进按钮这一排：它跟着操作走，又不会因为内容滚动而被盖住。
          */}
          <div
            className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
            data-testid="settings-status"
            role="status"
          >
            {status?.text ?? ""}
          </div>
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
          <button
            className="btn btn--ghost"
            onClick={() => void test()}
            disabled={!check.ok || busy || editingId === null}
            title={editingId === null ? "先保存这个网关，再测连接" : "用已保存的配置真发一次请求"}
            data-testid="settings-test"
          >
            测试连接
          </button>
          <button
            className="btn"
            onClick={() => void save()}
            disabled={!check.ok || busy || trimmedName === "" || nameError !== null}
            data-testid="settings-save"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 「系统」区（HIB-144/145）：关闭窗口的行为、开机自启、窗口记忆。
 *
 * 为什么要独立一段而不是继续塞进「外观」：这三项改的不是界面长相，而是
 * "点了 × 应用还在不在、明天开机它在不在"。用户是带着"我是不是把它关掉了"这个疑问进来的，
 * 把它和主题色混在一起答不了这个问题。
 *
 * 状态在这里自己拉，不往 SettingsPanel 抬 props：整个应用只有这一处读写它们，
 * 抬上去只会让网关表单多背三个无关的字段。
 */
function SystemSection(): React.JSX.Element {
  // 桥在挂载时取一次：window.hibot 是 preload 注入的，整个进程生命周期不会变
  const [bridge] = useState(currentBridge);
  // null = 还在读。此时开关一律禁用：先显示"关"再跳成"开"是在说假话
  const [state, setState] = useState<UiPrefsState | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (bridge === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const next = await loadPrefs(bridge);
        if (!cancelled) setState(next);
      } catch (error) {
        // 读不到就把原因说出来，而不是默默显示一排"关"的开关
        if (!cancelled) setStatus({ text: errorText(error), tone: "bad" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  async function apply(patch: Partial<UiPrefs>): Promise<void> {
    if (bridge === null || state === null) return;
    setBusy(true);
    const result = await savePrefs(bridge, patch, state);
    // 用回包里的状态，不本地翻转：开机自启可能被系统拒绝，那时开关必须跳回系统的实际值
    setState(result.state);
    setStatus(
      result.ok
        ? { text: "已生效", tone: "ok" }
        : { text: result.error ?? "没有保存成功", tone: "bad" },
    );
    setBusy(false);
  }

  if (bridge === null) {
    return (
      <section className="system" aria-labelledby="system-title" data-testid="settings-system">
        <h3 className="system__title" id="system-title">
          系统
        </h3>
        <p className="settings__hint">这版外壳没有接上系统设置，重新安装 HiBot 后可恢复。</p>
      </section>
    );
  }

  const prefs = state?.prefs ?? null;
  const disabled = busy || state === null;
  const closeToTray = prefs?.closeToTray ?? true;

  return (
    <section className="system" aria-labelledby="system-title" data-testid="settings-system">
      <h3 className="system__title" id="system-title">
        系统
      </h3>

      <div className="system__group">
        <span className="appearance__label" id="system-close-label">
          关闭窗口时
        </span>
        {/*
          分段控件复用外观区的样式（.appearance__segments / .appearance__segment）：
          这是同一个面板里的同一种控件，重写一份等于给以后改样式留两处。
          只有列数不同，见 47-system.css。
        */}
        <div
          className="appearance__segments system__segments"
          role="group"
          aria-labelledby="system-close-label"
        >
          <button
            type="button"
            className="appearance__segment"
            aria-pressed={closeToTray}
            onClick={() => void apply({ closeToTray: true })}
            disabled={disabled}
            data-testid="settings-close-tray"
          >
            收进托盘
          </button>
          <button
            type="button"
            className="appearance__segment"
            aria-pressed={!closeToTray}
            onClick={() => void apply({ closeToTray: false })}
            disabled={disabled}
            data-testid="settings-close-quit"
          >
            直接退出
          </button>
        </div>
        <span className="settings__hint">
          {closeToTray
            ? "点 × 后 HiBot 留在托盘，正在跑的回合和等着的审批不会中断。要真正退出，用托盘菜单的「退出 HiBot」。"
            : "点 × 就退出 HiBot，正在跑的回合会中断。"}
        </span>
      </div>

      <label className="settings__field settings__field--check">
        <input
          type="checkbox"
          className="settings__checkbox"
          checked={state?.autostart ?? false}
          disabled={disabled}
          onChange={(event) => void apply({ launchAtLogin: event.target.checked })}
          data-testid="settings-autostart"
        />
        <span>
          <span className="settings__label">开机自启</span>
          <span className="settings__hint">
            登录系统后自动启动，只到托盘、不弹窗。这里显示的是系统里的实际状态：在任务管理器里关掉后，它会跟着变回关。
          </span>
        </span>
      </label>

      <label className="settings__field settings__field--check">
        <input
          type="checkbox"
          className="settings__checkbox"
          checked={prefs?.rememberWindow ?? true}
          disabled={disabled}
          onChange={(event) => void apply({ rememberWindow: event.target.checked })}
          data-testid="settings-remember-window"
        />
        <span>
          <span className="settings__label">记住窗口大小与位置</span>
          <span className="settings__hint">
            下次打开时回到上次的位置与尺寸。换了显示器、或者上次那块副屏拔掉了，会回到主屏中间。
          </span>
        </span>
      </label>

      <p
        className={`settings__status ${status === null ? "" : `settings__status--${status.tone}`}`}
        role="status"
        data-testid="settings-system-status"
      >
        {state === null && status === null ? "正在读取系统设置…" : (status?.text ?? "")}
      </p>
    </section>
  );
}
