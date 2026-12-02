import { useEffect, useId, useRef, useState } from "react";
import type { ModelCapabilities, ProviderModels } from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import { formatModelCacheAge, modelCatalogLabel, modelOptions, probeProviderCapabilities } from "../../../lib/models.js";
import { ErrorState } from "../../../components/feedback.js";

/**
 * 探测后的主说明：只说三项结论各自的原因。
 *
 * 不是把「原因 · 刚刚检测 · 测的是网关上配的那个模型」串成一句：检测时间和检测对象
 * 是这份结论的元信息，塞在原因后面会变成第三段，把一句本来两行能说完的话拉成三行
 * （视觉清单 #8）。它们由下面的 capabilitySource 单独一行说。
 */
export function capabilitySummary(capabilities: ModelCapabilities): string {
  return capabilityReasons(capabilities).map(readableReason).join("；");
}

/** 悬停用的完整文案：保留网关原始回包，视觉上被两行上限压掉的细节从这里取 */
export function capabilityDetail(capabilities: ModelCapabilities): string {
  return capabilityReasons(capabilities).join("；");
}

/** 三项原因按顺序取出来；旧宿主缺哪项就跳过，不留下空的分号 */
function capabilityReasons(capabilities: ModelCapabilities): string[] {
  return [capabilities.reason, capabilities.streamReason, capabilities.reasoningReason].filter(
    (line): line is string => typeof line === "string" && line !== "",
  );
}

/**
 * 网关的错误体会被宿主压平后原样带进 reason（常见是一整段 JSON）。
 *
 * 两行说明里铺一段 JSON，真正的原因就被挤没了——所以界面上只留「网关不接受 tools
 * 参数（HTTP 400）」这种人话前缀，JSON 详情仍可从悬停的完整 title 里看。
 */
function readableReason(reason: string): string {
  const rawBody = reason.indexOf("：{");
  return rawBody === -1 ? reason : reason.slice(0, rawBody);
}

/** 结论旁注：什么时候测的、测的是哪个模型。单独一行，字号与颜色都比主说明弱一档 */
export function capabilitySource(capabilities: ModelCapabilities, now: number): string {
  return `${formatModelCacheAge(capabilities.probedAt, now)}检测 · 测的是网关上配的那个模型`;
}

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
  showCapability = false,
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
  /** 字段下方那行补充说明；undefined = 不显示（调用方按处境决定要不要说，所以显式允许 undefined） */
  hint?: string | undefined;
  /** 按钮为什么灰着；两个入口的原因不同（设置里是新网关还没保存） */
  disabledHint?: string;
  /**
   * 是否显示「工具调用能力」这一行（含检测按钮）。
   *
   * 默认关：启动向导里门关着的原因和这里一样——那时网关还没保存，检测必然失败，
   * 摆一枚灰徽章只会让首次配置更难看懂。目前只有 Bot 设置打开它。
   */
  showCapability?: boolean;
}): React.JSX.Element {
  // null = 还没拉过。不能用空数组代替：那会让"没拉过"显示成"拉到了 0 个模型"
  const [catalog, setCatalog] = useState<ProviderModels | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const listId = useId();
  /** 当前输入框绑定的网关。请求回来时用它判断"等的时候有没有换网关" */
  const activeProvider = useRef(providerId);

  // null = 还没检测过。和清单不同，这里不会自动拉：检测一次要真发两次请求（各约 1 token）
  const [capabilities, setCapabilities] = useState<ModelCapabilities | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  // 换网关后旧清单不属于新网关：留着会让用户点一个那个网关根本没有的模型
  useEffect(() => {
    activeProvider.current = providerId;
    setCatalog(null);
    setLoadError(null);
    // 探测结论同理：换了网关还说"不支持工具"就是在说另一个网关的事
    setCapabilities(null);
    setProbeError(null);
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

  /**
   * 检测工具调用能力。
   *
   * 第二次点带上 refresh：按钮在已经测过时文案是「重新检测」，用户点它就是想
   * "现在再试一次"（换了模型、充了额度），而不是再看一遍 24 小时前的旧结论。
   */
  async function probe(forceRefresh = capabilities !== null): Promise<void> {
    if (providerId === null) return;
    const requestedFor = providerId;
    setProbeBusy(true);
    setProbeError(null);
    try {
      const result = await probeProviderCapabilities(requestedFor, forceRefresh);
      // 等的时候换了网关：这份结论属于上一个网关，丢掉
      if (activeProvider.current !== requestedFor) return;
      setCapabilities(result);
    } catch (error) {
      if (activeProvider.current !== requestedFor) return;
      setProbeError(errorText(error));
    } finally {
      setProbeBusy(false);
    }
  }

  const options = catalog === null ? [] : modelOptions(catalog.models);
  /** 三态徽章的文案与配色。配色只是辅助：三句话本身就说得清结论，看不见颜色也不会误读 */
  const badge =
    capabilities === null || capabilities.tools === "unknown"
      ? { label: "未检测", tone: "unknown" as const }
      : capabilities.tools
        ? { label: "支持工具", tone: "ok" as const }
        : { label: "不支持工具（只能纯对话）", tone: "bad" as const };
  /*
   * 流式单独一枚，不和工具合成一句：两项结论可能相反（能调工具、但网关把流式降级了），
   * 合起来说用户就分不清该换模型还是该换个网关。
   * 老宿主的结论里没有这一项——缺省当"未检测"，不能显示成"不支持"。
   */
  const stream = capabilities === null ? "unknown" : (capabilities.stream ?? "unknown");
  const streamBadge =
    stream === "unknown"
      ? { label: "流式：未检测", tone: "unknown" as const }
      : stream
        ? { label: "流式：支持", tone: "ok" as const }
        : { label: "流式：不支持", tone: "bad" as const };
  /*
   * 第三枚：思考内容。
   *
   * "不支持"刻意不用红色（bad）：模型不产思考摘要并不是故障，用户也没有任何要修的东西
   * ——真正要换模型的只有"不支持工具"那一枚。红色在这里等于替用户报了一个假警。
   * 老宿主的结论里没有这一项，缺省当"未检测"，不能显示成"不支持"。
   */
  const reasoning = capabilities === null ? "unknown" : (capabilities.reasoning ?? "unknown");
  const reasoningBadge =
    reasoning === "unknown"
      ? { label: "思考：未检测", tone: "unknown" as const }
      : reasoning
        ? { label: "思考：支持", tone: "ok" as const }
        : { label: "思考：不支持", tone: "unknown" as const };
  const embeddings = capabilities?.embeddings ?? catalog?.embeddings ?? "unknown";
  const embeddingsReason = capabilities?.embeddingsReason ?? catalog?.embeddingsReason;
  const embeddingsBadge: { label: string; tone: "ok" | "bad" | "unknown" } =
    embeddings === true
      ? { label: "已支持（下一轮启用）", tone: "ok" }
      : embeddings === false
        ? { label: "不支持", tone: "bad" }
        : { label: "未探测", tone: "unknown" };
  const capabilityHint =
    capabilities === null
      ? "会发三次极小的真实请求：前两次各约 1 token，问思考的那次最多 64 token（思考模型在小上限下常常还没开始就被截断），确认这个模型支不支持工具调用、流式输出与思考内容。"
      : capabilitySummary(capabilities);
  /** 探测过才有旁注；未检测时那行"会发三次..."本身就是操作说明，不需要再加元信息 */
  const capabilitySourceText =
    capabilities === null ? null : capabilitySource(capabilities, Date.now());
  /** 悬停用的完整文案：比两行主说明多出被省略掉的网关原始回包 */
  const capabilityFullText = capabilities === null ? null : capabilityDetail(capabilities);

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
          {/* 拉失败时的"再点一次"由下面那条错误态给（它带自己的重试按钮），
              这颗按钮保持"获取/刷新"的本义，免得同一格里出现两颗都叫「重试」的按钮 */}
          {busy ? "获取中…" : catalog === null ? "获取模型列表" : "刷新"}
        </button>
      </div>
      {/*
        过时清单不藏起来：模型名照选照填，但必须当场说清"这不是刚拉的"。
        title 放上游的失败原因（已擦过密钥），一句话能说出该去修网关还是该换个模型。
      */}
      {catalog === null ? null : (
        <span
          className="settings__hint"
          data-testid={`${testId}-meta`}
          data-stale={catalog.stale ? "true" : undefined}
          title={catalog.stale ? (catalog.staleReason ?? "网关这次没拉通") : undefined}
        >
          {modelCatalogLabel(catalog, Date.now())}
        </span>
      )}
      {/*
        拉清单失败用错误态（带重试）而不是一行红字：模型清单是"可选辅助"，
        真正要区分的是"没读到网关的清单"与"这个网关就是没有清单"——
        前者点了重试能好，后者不能说"没有模型"（那等于替网关下结论）。
        清单没拉到时输入框一直可用，模型名照手填：那是用户此刻唯一的出路。
      */}
      {loadError === null ? null : (
        <ErrorState
          title={catalog === null ? "没读到模型清单" : "没能刷新模型清单"}
          detail={loadError}
          onRetry={() => void load(false)}
          retrying={busy}
          testId={`${testId}-load-error`}
          retryTestId={`${testId}-load-retry`}
        />
      )}
      {loadError !== null && catalog === null ? (
        <span className="settings__hint">不耽误填：模型名可以直接敲进去，填完照样能保存。</span>
      ) : null}
      {showCapability ? (
        <>
          <div className="model-capability">
            <span
              className={`model-capability__badge model-capability__badge--${badge.tone}`}
              data-testid="model-capability"
            >
              {badge.label}
            </span>
            <span
              className={`model-capability__badge model-capability__badge--${streamBadge.tone}`}
              data-testid="model-capability-stream"
            >
              {streamBadge.label}
            </span>
            <span
              className={`model-capability__badge model-capability__badge--${reasoningBadge.tone}`}
              data-testid="model-capability-reasoning"
            >
              {reasoningBadge.label}
            </span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void probe()}
              disabled={disabled || probeBusy || providerId === null}
              title={
                providerId === null
                  ? disabledHint
                  : "真的发三次极小的请求（前两次各约 1 token，问思考那次最多 64 token），确认这个模型支不支持工具调用、流式输出与思考内容"
              }
              data-testid="model-probe"
            >
              {probeBusy ? "检测中…" : capabilities === null ? "检测能力" : "重新检测"}
            </button>
          </div>
          <div className="model-capability" data-testid="embeddings-capability-row">
            <span className="settings__hint">Embedding / 语义召回：</span>
            <span
              className={`model-capability__badge model-capability__badge--${embeddingsBadge.tone}`}
              data-testid="embeddings-capability"
              title={embeddingsReason}
            >
              {embeddingsBadge.label}
            </span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void probe(true)}
              disabled={disabled || probeBusy || providerId === null}
              title={providerId === null ? disabledHint : "向网关重新探测 /embeddings 接口"}
              data-testid="probe-embeddings"
            >
              {probeBusy ? "探测中…" : "重新探测"}
            </button>
          </div>
          <span
            // 未检测时那段"会发三次、各花多少 token"是操作说明，必须完整可见；
            // 两行上限只管探测后的原因列表。
            className={`settings__hint${capabilities === null ? "" : " model-capability__hint"}`}
            data-testid="model-capability-hint"
            // 两行以外会截断，完整文案必须能从 title 拿到（和步骤行同一个原则）
            title={capabilityFullText ?? undefined}
          >
            {capabilityHint}
          </span>
          {capabilitySourceText === null ? null : (
            <span className="model-capability__source" data-testid="model-capability-source">
              {capabilitySourceText}
            </span>
          )}
          {probeError === null ? null : (
            <span className="settings__error" data-testid="model-probe-error">
              {probeError}
            </span>
          )}
        </>
      ) : null}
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
