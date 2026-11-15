import { useEffect, useId, useRef, useState } from "react";
import type { ProviderModels } from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import { modelCatalogLabel, modelOptions } from "../../../lib/models.js";

/**
 * 模型名输入 + 「获取模型列表」。
 *
 * 设置面板和 Bot 设置都要挑模型，抄两遍就会出现两套加载/错误文案；
 * 这里把"拉清单、缓存状态、datalist 选项"收成一个组件，两个入口共用同一份行为。
 *
 * 用原生 datalist 而不是自绘下拉：键盘上下选择、点选填入、输入过滤都是浏览器自带的，
 * 自绘一套轻量下拉光是把焦点与 Esc 处理对就要多写一百行。
 */
export function ModelNameField({
  client,
  providerId,
  value,
  onChange,
  label,
  placeholder,
  testId,
  disabled = false,
  maxLength,
  fieldError = null,
  hint,
  disabledHint = "先选择网关，再获取模型列表",
}: {
  client: HibotClient;
  /** 用哪个网关的清单；null = 还没保存/还没选到网关，按钮禁用 */
  providerId: string | null;
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  testId: string;
  disabled?: boolean;
  maxLength?: number;
  /** 外部表单的校验红字（与"拉取失败"分开：一个是输入问题，一个是网关问题） */
  fieldError?: string | null;
  hint?: string;
  /** 按钮为什么灰着；两个入口的原因不同（设置里是新网关还没保存） */
  disabledHint?: string;
}): React.JSX.Element {
  // null = 还没拉过。不能用空数组代替：那会让"没拉过"显示成"拉到了 0 个模型"
  const [catalog, setCatalog] = useState<ProviderModels | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const listId = useId();
  /** 当前输入框绑定的网关。请求回来时用它判断"等的时候有没有换网关" */
  const activeProvider = useRef(providerId);

  // 换网关后旧清单不属于新网关：留着会让用户点一个那个网关根本没有的模型
  useEffect(() => {
    activeProvider.current = providerId;
    setCatalog(null);
    setLoadError(null);
  }, [providerId]);

  async function load(refresh: boolean): Promise<void> {
    if (providerId === null) return;
    const requestedFor = providerId;
    setBusy(true);
    setLoadError(null);
    try {
      const result = await client.listProviderModels(requestedFor, refresh);
      // 等待期间用户换了网关：这份清单已经不属于当前输入框，丢掉
      if (activeProvider.current !== requestedFor) return;
      setCatalog(result);
    } catch (error) {
      if (activeProvider.current !== requestedFor) return;
      setLoadError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const options = catalog === null ? [] : modelOptions(catalog.models);

  return (
    <div className="settings__field">
      <span className="settings__label">{label}</span>
      <div className="settings__field-row">
        <input
          className="settings__input"
          spellCheck={false}
          autoComplete="off"
          // 有候选才挂 list：空 datalist 在部分浏览器里会弹出空面板
          list={options.length === 0 ? undefined : listId}
          {...(maxLength === undefined ? {} : { maxLength })}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        />
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => void load(catalog !== null)}
          disabled={disabled || busy || providerId === null}
          title={providerId === null ? disabledHint : "用已保存的地址和密钥向网关要模型清单"}
          data-testid={`${testId}-fetch`}
        >
          {busy ? "获取中…" : catalog === null ? "获取模型列表" : "刷新"}
        </button>
      </div>
      {catalog === null ? null : (
        <span className="settings__hint" data-testid={`${testId}-meta`}>
          {modelCatalogLabel(catalog, Date.now())}
        </span>
      )}
      {loadError === null ? null : (
        <span className="settings__error" data-testid={`${testId}-error`}>
          {loadError}
        </span>
      )}
      {fieldError === null ? null : <span className="settings__error">{fieldError}</span>}
      {hint === undefined ? null : <span className="settings__hint">{hint}</span>}
      <datalist id={listId}>
        {options.map((model) => (
          <option value={model} key={model} />
        ))}
      </datalist>
    </div>
  );
}
