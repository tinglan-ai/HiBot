import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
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
  MESSAGE_LAYOUTS,
  THEME_ACCENTS,
  THEME_MODES,
  getMessageLayout,
  getTheme,
  setMessageLayout,
  setTheme,
  subscribeMessageLayout,
  subscribeTheme,
} from "../../../lib/theme.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { ErrorState } from "../../../components/feedback.js";
import { ModelNameField } from "./model-name-field.js";
import { ImageSection } from "../sections/image-section.js";
import { NotifySection } from "../sections/notify-section.js";
import { PermissionSection } from "../sections/permission-section.js";
import { PolicySection } from "../sections/policy-section.js";
import { RulesSection } from "../sections/rules-section.js";
import { SystemSection } from "../sections/system-section.js";
import { UpdateSection } from "../sections/update-section.js";
import { UsageSection } from "../sections/usage-section.js";
import { ContextSection } from "../sections/context-section.js";
import { SkillsSection } from "../sections/skills-section.js";

const SETTINGS_GROUPS = [
  {
    id: "model",
    label: "模型与网关",
    items: [
      ["providers", "模型网关"],
      ["image", "生图"],
    ],
  },
  {
    id: "chat",
    label: "对话与上下文",
    items: [
      ["context", "上下文"],
      ["skills", "技能"],
      ["rules", "定时规则"],
    ],
  },
  {
    id: "safety",
    label: "权限与审批",
    items: [
      ["permission", "权限"],
      ["policy", "公司策略"],
    ],
  },
  {
    id: "appearance",
    label: "外观与通知",
    items: [
      ["appearance", "外观"],
      ["notify", "通知"],
    ],
  },
  {
    id: "system",
    label: "系统",
    items: [
      ["system", "窗口与数据"],
      ["usage", "用量"],
      ["update", "更新"],
    ],
  },
  // as: 保持分组与子项字面量联合类型，供 SettingsSectionKey 推导
] as const;

type SettingsSectionKey = (typeof SETTINGS_GROUPS)[number]["items"][number][0];

/**
 * 模型接入设置。
 *
 * 宿主那三个接口只吐"配没配"和密钥尾号，所以面板里任何地方都不出现明文——
 * 包括输入框：打开就留空，敲进去的那一次保存完也立刻清掉。
 */
export function SettingsPanel({
  client,
  initialSection = "providers",
  motion,
  onMotionChange,
  onClose,
  onSaved,
  currentAgentId = null,
}: {
  client: HibotClient;
  initialSection?: SettingsSectionKey;
  /** 动效偏好。状态放在 App：它要在应用启动时就落到 <html>，不能等设置面板打开 */
  motion: MotionPreference;
  onMotionChange: (next: MotionPreference) => void;
  onClose: () => void;
  /** 保存成功后通知主界面刷新"配没配"，首屏引导要跟着变 */
  onSaved: () => void;
  currentAgentId?: string | null;
}): React.JSX.Element {
  const [section, setSection] = useState<SettingsSectionKey>(initialSection);
  const [navQuery, setNavQuery] = useState("");
  // null = 还没拉到。空数组 = 一个网关都没有，两者不能混：还没拉到就说"没配过"是在说假话
  const [providers, setProviders] = useState<ProviderList | null>(null);
  const [providersLoading, setProvidersLoading] = useState(true);
  /**
   * 读网关清单失败的原因。必须与"一个网关都没配"分开：
   * 把失败画成空列表，用户会以为自己的网关被删了（这正是 M2 四态要防的假空态）。
   */
  const [providersError, setProvidersError] = useState<string | null>(null);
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
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const requestClose = useCallback(() => {
    if (closing) return;
    const reduced =
      document.documentElement.getAttribute("data-motion") === "reduced" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, 200);
  }, [closing, onClose]);
  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);
  const dialogRef = useDialogFocus<HTMLDivElement>(requestClose);
  // 主题状态的唯一来源是 lib/theme.ts 的 store：面板只读它、写它，不自己留一份副本，
  // 否则将来的命令面板改了主题，这里会显示上一个值。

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

  /**
   * 读网关清单，失败单独记一条 `providersError`。
   *
   * 以前失败只写进底部状态行，`providers` 停在 null，网关那一段就永远显示
   * 「正在读取网关…」——"没读到"被画成了"永远在读"，用户等再久也等不到重试按钮。
   *
   * selectDefault 由调用点决定：打开面板时选中默认网关（用户多半是来改它），
   * 点重试时如果用户已经动过表单就不抢——异步返回的"切到默认网关"会把他刚敲的
   * 名字/地址/密钥全抹掉。
   */
  const loadProviders = useCallback(
    async (selectDefault: boolean): Promise<void> => {
      setProvidersLoading(true);
      setProvidersError(null);
      try {
        const list = await reloadProviders();
        // 一条都没有时不要碰表单：用户可能已经开始填第一个网关
        if (selectDefault && list.providers.length > 0) {
          editProvider(list.providers.find((p) => p.isDefault) ?? list.providers[0] ?? null);
        }
      } catch (error) {
        setProvidersError(errorText(error));
      } finally {
        setProvidersLoading(false);
      }
    },
    [editProvider, reloadProviders],
  );

  useEffect(() => {
    void loadProviders(true);
  }, [loadProviders]);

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
    <div className={`settings${closing ? " settings--closing" : ""}`} data-testid="settings-backdrop" onClick={requestClose}>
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
        <header className="preferences__header">
          <h2 className="settings__title" id="settings-title">
            设置
          </h2>
          <button type="button" className="dialog-close" onClick={requestClose} disabled={closing} aria-label="关闭设置">×</button>
        </header>
        <div className="preferences__layout">
          <nav
            className="preferences__nav"
            aria-label="设置分类"
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
                return;
              }
              const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-settings-nav]")];
              if (buttons.length === 0) return;
              const current = document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
              let nextIndex = 0;
              if (event.key === "ArrowDown") nextIndex = current < 0 ? 0 : (current + 1) % buttons.length;
              else if (event.key === "ArrowUp") nextIndex = current <= 0 ? buttons.length - 1 : current - 1;
              else if (event.key === "End") nextIndex = buttons.length - 1;
              event.preventDefault();
              buttons[nextIndex]?.focus();
            }}
          >
            <div className="preferences__search-wrap">
              <input
                type="search"
                className="preferences__search"
                value={navQuery}
                onChange={(event) => setNavQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && navQuery !== "") {
                    event.preventDefault();
                    event.stopPropagation();
                    setNavQuery("");
                  } else if (event.key === "ArrowDown") {
                    const first = event.currentTarget.closest("nav")?.querySelector<HTMLButtonElement>("button[data-settings-nav]");
                    if (first) {
                      event.preventDefault();
                      first.focus();
                    }
                  }
                }}
                placeholder="筛选设置…"
                aria-label="筛选设置分类"
                data-testid="settings-nav-search"
              />
            </div>
            <div className="preferences__nav-list">
            {(() => {
              const q = navQuery.trim().toLowerCase();
              const filteredGroups = SETTINGS_GROUPS.map((group) => ({
                ...group,
                items: group.items.filter(
                  ([key, label]) =>
                    q === "" ||
                    label.toLowerCase().includes(q) ||
                    key.toLowerCase().includes(q) ||
                    group.label.toLowerCase().includes(q),
                ),
              })).filter((group) => group.items.length > 0);
              if (filteredGroups.length === 0) {
                return (
                  <p className="preferences__nav-empty" data-testid="settings-nav-empty">
                    没有匹配的设置项
                  </p>
                );
              }
              return filteredGroups.map((group) => (
                <div key={group.id} className="preferences__group" role="group" aria-label={group.label}>
                  <div className="preferences__group-title">{group.label}</div>
                  {group.items.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      data-settings-nav={key}
                      aria-pressed={section === key}
                      data-testid={`settings-nav-${key}`}
                      onClick={() => setSection(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ));
            })()}
            </div>
          </nav>
          <div className="preferences__content" key={section}>
          {section === "providers" ? <section aria-labelledby="settings-provider-title">
          <h3 className="appearance__title" id="settings-provider-title">模型网关</h3>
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

          {/*
            四态（M2）：没读到 / 正在读 / 真的一个都没有 / 有内容。
            「没读到」必须排在最前面——它和「还没有网关」是两件事，
            画成同一句会让用户以为自己的网关被删了。
          */}
          {providersError !== null ? (
            <ErrorState
              title="没能读到网关"
              detail={providersError}
              onRetry={() => void loadProviders(!dirty)}
              retrying={providersLoading}
              testId="settings-providers-error"
              retryTestId="settings-providers-retry"
            />
          ) : providers === null ? (
            <p className="settings__hint" data-testid="settings-providers-loading">
              正在读取网关…
            </p>
          ) : providers.providers.length === 0 ? (
            <p className="settings__hint providers__empty">
              还没有网关。填一个地址和密钥，第一个会自动成为默认网关。
            </p>
          ) : (
            <div className="providers" data-testid="settings-providers">
              {providers.providers.map((provider) => (
                <div
                  className="provider-row"
                  key={provider.id}
                  data-testid="settings-provider"
                  data-editing={editingId === provider.id ? "true" : undefined}
                >
                  {/* 首字母徽记：让每行网关有身份，长列表里扫起来不必逐字读名字 */}
                  <span className="provider-row__mark" aria-hidden="true">
                    {provider.name.trim().slice(0, 1) || "网"}
                  </span>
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
                        className="btn btn--ghost btn--sm provider-row__delete"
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
                  className="btn btn--sm btn--danger-solid"
                  onClick={() => void removeProvider(confirmDeleteId)}
                  disabled={busy}
                  data-testid="settings-provider-delete-ok"
                >
                  删除
                </button>
              </span>
            </div>
          )}

          {/* 表单字段收进一张浅底卡片：与上方的网关列表是"选谁"和"改谁"两层，
              不是一列从头到尾的裸表单 */}
          <div className="settings__form">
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
              showCapability
            />

            <label className="settings__field settings__field--key">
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
            <div className="settings__actions preferences__provider-actions">
              <div className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
                data-testid="settings-status" role="status">
                {status?.text ?? ""}
              </div>
              <button className="btn btn--ghost" onClick={() => void test()}
                disabled={!check.ok || busy || editingId === null}
                title={editingId === null ? "先保存这个网关，再测连接" : "用已保存的配置真发一次请求"}
                data-testid="settings-test">
                测试连接
              </button>
              <button className="btn" onClick={() => void save()}
                disabled={!check.ok || busy || trimmedName === "" || nameError !== null} data-testid="settings-save">
                保存
              </button>
            </div>
          </div>
          </section> : null}

          {section === "image" ? <ImageSection client={client} /> : null}
          {section === "appearance" ? <AppearanceSection motion={motion} onMotionChange={onMotionChange} /> : null}
          {section === "permission" ? <PermissionSection client={client} /> : null}
          {section === "policy" && typeof window !== "undefined" ? (
            <PolicySection origin={window.hibot.origin} token={window.hibot.token} />
          ) : null}
          {section === "system" ? <SystemSection /> : null}
          {section === "rules" && typeof window !== "undefined" ? (
            <RulesSection origin={window.hibot.origin} token={window.hibot.token} />
          ) : null}
          {section === "notify" ? <NotifySection /> : null}
          {section === "usage" ? <UsageSection client={client} /> : null}
          {section === "context" ? <ContextSection client={client} /> : null}
          {section === "skills" ? <SkillsSection client={client} agentId={currentAgentId} /> : null}
          {section === "update" ? <UpdateSection client={client} /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function AppearanceSection({ motion, onMotionChange }: {
  motion: MotionPreference;
  onMotionChange: (next: MotionPreference) => void;
}): React.JSX.Element {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);
  const messageLayout = useSyncExternalStore(
    subscribeMessageLayout,
    getMessageLayout,
    getMessageLayout,
  );
  return (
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
            <div className="appearance__group">
              <span className="appearance__label" id="appearance-layout-label">
                消息布局
              </span>
              <div className="appearance__segments appearance__segments--2" role="group" aria-labelledby="appearance-layout-label">
                {MESSAGE_LAYOUTS.map((layout) => (
                  <button
                    key={layout.id}
                    type="button"
                    className="appearance__segment"
                    aria-pressed={messageLayout === layout.id}
                    onClick={() => setMessageLayout(layout.id)}
                    data-testid={`message-layout-${layout.id}`}
                  >
                    {layout.label}
                  </button>
                ))}
              </div>
            </div>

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
  );
}

