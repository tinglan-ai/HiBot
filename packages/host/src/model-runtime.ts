import { randomUUID } from "node:crypto";
import { createOpenAiCompatibleProvider } from "@hibot/llm";
import type { LlmProvider } from "@hibot/llm";
import type {
  ModelSettings,
  ProviderList,
  ProviderSettings,
  SaveModelSettingsInput,
  SaveProviderInput,
} from "@hibot/protocol";
import { capabilityCacheKey, gateToolsByCapability, nonStreamFetch } from "./capability.js";
import {
  DEFAULT_PROVIDER_ID,
  DEFAULT_PROVIDER_NAME,
  readProvidersConfig,
  writeProvidersConfig,
  type ProviderConfig,
  type ProvidersConfig,
} from "./config.js";
import { keySuffixOf, readProbeCache } from "./model-catalog.js";
import type { SecretStore } from "./secrets.js";

export interface ResolvedModel {
  provider: LlmProvider;
  model: string;
}

/**
 * 网关的操作结果。失败也返回结论而不是抛：界面要的是"为什么不行"的人话。
 *
 * 用联合类型而不是两个字段（ok + error）：调用方一旦判了 ok 就不用再判 error 有没有值。
 */
export type ProviderOp =
  | { ok: true; provider: ProviderSettings }
  | { ok: false; code: "not_found" | "conflict"; message: string };

export interface ModelRuntime {
  /** 旧接口：默认网关的视图 */
  settings(): ModelSettings;
  /** 旧接口：写默认网关（没有默认网关就建一个） */
  save(input: SaveModelSettingsInput): ModelSettings;
  /** 脱敏列表：只有尾号，没有 keyId 与明文 */
  providers(): ProviderList;
  /** 第一个网关自动成为默认网关 */
  createProvider(input: SaveProviderInput): ProviderSettings;
  updateProvider(id: string, input: SaveProviderInput): ProviderOp;
  /** conflict：删的是默认网关，或这是最后一个网关（至少留一个，否则设置页会空白） */
  removeProvider(id: string): { ok: true } | { ok: false; code: "not_found" | "conflict"; message: string };
  setDefaultProvider(id: string): { ok: true } | { ok: false; code: "not_found"; message: string };
  /** null = 默认网关。latencyMs 只在真的发了请求时才有（HIB-124） */
  testProvider(id: string | null): Promise<{ ok: boolean; message: string; latencyMs?: number }>;
  /** 旧接口：测默认网关 */
  testConnection(): Promise<{ ok: boolean; message: string; latencyMs?: number }>;
  resolve(agent?: { providerId?: string | null; model?: string | null }): ResolvedModel | null;
}

export interface ModelRuntimeOptions {
  dataDir: string;
  secrets: SecretStore;
  /** 测试注入 */
  fetchImpl?: typeof fetch;
  /** 测试注入，默认 10s */
  testTimeoutMs?: number;
}

const defaultOf = (config: ProvidersConfig): ProviderConfig | null =>
  config.providers.find((p) => p.id === config.defaultProviderId) ?? null;

/** 去掉尾斜杠：用户会贴带 / 的地址，拼 `/models` 时就变成 `//models` */
const normalizeBaseURL = (value: string): string => value.trim().replace(/\/+$/, "");

/** 写入一条网关；没有默认就把这条设为默认（第一个网关必须能直接用） */
const upsert = (config: ProvidersConfig, provider: ProviderConfig): ProvidersConfig => ({
  providers: config.providers.some((p) => p.id === provider.id)
    ? config.providers.map((p) => (p.id === provider.id ? provider : p))
    : [...config.providers, provider],
  defaultProviderId: config.defaultProviderId ?? provider.id,
});

/**
 * 把"配置文件 + 密钥库 + 适配器"串成一个东西。
 *
 * 关键点：**每次发消息都重新 resolve**，所以用户在设置里改完立刻生效，
 * 不需要重启应用，也不需要宿主重建。provider 实例按"地址 + 密钥"缓存。
 */
export function createModelRuntime(options: ModelRuntimeOptions): ModelRuntime {
  const { dataDir, secrets } = options;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  /** 一个网关一个实例：地址和密钥都没变就复用，变了自然落不到同一个 key 上 */
  const cached = new Map<string, LlmProvider>();

  /** 地址、模型、密钥三者齐全且解得开，才算"能用" */
  const usable = (p: ProviderConfig): boolean =>
    p.baseURL !== "" && p.model !== "" && p.keyId !== null && secrets.get(p.keyId) !== null;

  /** 界面视图：只有尾号，没有明文（《05》§3） */
  const describe = (p: ProviderConfig, isDefault: boolean): ProviderSettings => ({
    id: p.id,
    name: p.name,
    baseURL: p.baseURL,
    model: p.model,
    keyTail: p.keyTail,
    configured: usable(p),
    isDefault,
  });

  /**
   * 界面视图。
   *
   * 不带 injected：那是"宿主怎么装配的"（测试/E2E 注入替身 vs 用户自己配），
   * 不是网关配置的一部分，只有 app.ts 知道。由路由层补这个字段，
   * 这里的返回值就是纯粹的配置视图——单测里那个 toEqual 也才继续有意义。
   */
  const toModelSettings = (p: ProviderConfig): ModelSettings => ({
    configured: usable(p),
    baseURL: p.baseURL,
    model: p.model,
    keyTail: p.keyTail,
  });



  interface PreparedProvider {
    config: ProviderConfig;
    /** 本次新落盘的密文；写配置失败时要删掉，不能留孤儿 */
    newKeyId: string | null;
    /** 配置写成功之后才能删的旧密文 */
    obsoleteKeyId: string | null;
  }

  /**
   * 拼出要落盘的一条网关，但**不删旧密文**。
   *
   * 顺序必须是：存新密文 → 写配置 → 删旧密文。先删旧密文再写配置的话，
   * 写盘失败时旧配置还指向一个已经不存在的密钥，用户刚填的 Key 直接丢了。
   * 新密文先落盘则最多在写盘失败时多一个孤儿，清理掉即可。
   */
  const toProviderConfig = (
    id: string,
    name: string,
    before: ProviderConfig | null,
    input: { baseURL: string; model: string; apiKey?: string | undefined },
  ): PreparedProvider => {
    let keyId = before?.keyId ?? null;
    let keyTail = before?.keyTail ?? null;
    let newKeyId: string | null = null;
    let obsoleteKeyId: string | null = null;
    if (input.apiKey !== undefined) {
      const stored = secrets.put(input.apiKey);
      newKeyId = stored.keyId;
      // 旧 keyId 与新 keyId 必然不同（每次 put 都是新的 UUID），写完配置再删
      if (before !== null && before.keyId !== null) obsoleteKeyId = before.keyId;
      keyId = stored.keyId;
      keyTail = stored.tail;
    }
    return {
      config: {
        id,
        name,
        baseURL: normalizeBaseURL(input.baseURL),
        model: input.model.trim(),
        keyId,
        keyTail,
      },
      newKeyId,
      obsoleteKeyId,
    };
  };

  /**
   * 写配置；失败回滚新密文，成功后才删旧密文。
   *
   * 任何一步失败都不能让磁盘上出现"配置指向不存在的密钥"或"旧配置的密钥被提前删掉"。
   */
  const commitProvider = (config: ProvidersConfig, prepared: PreparedProvider): void => {
    try {
      writeProvidersConfig(dataDir, config);
    } catch (error) {
      if (prepared.newKeyId !== null) secrets.remove(prepared.newKeyId);
      throw error;
    }
    if (prepared.obsoleteKeyId !== null) secrets.remove(prepared.obsoleteKeyId);
  };

  const probe = async (id: string | null): Promise<{ ok: boolean; message: string; latencyMs?: number }> => {
    const config = readProvidersConfig(dataDir);
    const target = id === null ? defaultOf(config) : (config.providers.find((p) => p.id === id) ?? null);
    if (target === null) {
      return { ok: false, message: id === null ? "还没填网关地址" : "找不到这个网关" };
    }
    if (target.baseURL === "") return { ok: false, message: "还没填网关地址" };
    const apiKey = target.keyId === null ? null : secrets.get(target.keyId);
    if (apiKey === null) return { ok: false, message: "还没填 API Key" };

    const startedAt = Date.now();
    try {
      // 用 /models 探测而不是 /chat/completions：不花 token，也能同时验证地址和密钥
      const res = await doFetch(`${target.baseURL}/models`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(options.testTimeoutMs ?? 10_000),
      });
      const latencyMs = Date.now() - startedAt;
      if (!res.ok) {
        return {
          ok: false,
          message:
            res.status === 401 || res.status === 403 ? `密钥不对（HTTP ${res.status}）` : `网关返回 HTTP ${res.status}`,
          latencyMs,
        };
      }
      const body = (await res.json().catch(() => null)) as { data?: unknown[] } | null;
      const count = Array.isArray(body?.data) ? body.data.length : 0;
      return { ok: true, message: count > 0 ? `连上了，这个 Key 能看到 ${count} 个模型` : "连上了", latencyMs };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // 连不上也给出耗时：用户能分清"立刻被拒"还是"等了 10 秒才超时"
      return { ok: false, message: `连不上：${detail}`, latencyMs: Date.now() - startedAt };
    }
  };

  return {
    settings() {
      const config = readProvidersConfig(dataDir);
      const provider = defaultOf(config);
      return provider ? toModelSettings(provider) : { configured: false, baseURL: "", model: "", keyTail: null };
    },

    save(input) {
      const config = readProvidersConfig(dataDir);
      const current = defaultOf(config);
      // 老接口只碰默认网关：id 与名字沿用；一个都没有时用固定的 "default"，
      // 这样老配置文件升级过来的那条会被原地改，而不是多出一条影子网关
      const prepared = toProviderConfig(current?.id ?? DEFAULT_PROVIDER_ID, current?.name ?? DEFAULT_PROVIDER_NAME, current, input);
      commitProvider(upsert(config, prepared.config), prepared);
      return toModelSettings(prepared.config);
    },

    providers() {
      const config = readProvidersConfig(dataDir);
      return {
        providers: config.providers.map((p) => describe(p, p.id === config.defaultProviderId)),
        defaultProviderId: config.defaultProviderId,
      };
    },

    createProvider(input) {
      const config = readProvidersConfig(dataDir);
      const prepared = toProviderConfig(randomUUID(), input.name.trim(), null, input);
      const isDefault = config.defaultProviderId === null;
      commitProvider(upsert(config, prepared.config), prepared);
      return describe(prepared.config, isDefault);
    },

    updateProvider(id, input) {
      const config = readProvidersConfig(dataDir);
      const current = config.providers.find((p) => p.id === id) ?? null;
      if (current === null) return { ok: false, code: "not_found", message: "找不到这个网关" };
      const prepared = toProviderConfig(current.id, input.name.trim(), current, input);
      commitProvider(upsert(config, prepared.config), prepared);
      return { ok: true, provider: describe(prepared.config, config.defaultProviderId === id) };
    },

    removeProvider(id) {
      const config = readProvidersConfig(dataDir);
      const current = config.providers.find((p) => p.id === id) ?? null;
      if (current === null) return { ok: false, code: "not_found", message: "找不到这个网关" };
      // 默认网关不能删：删完就没有"没选网关的 Bot"该走哪条了，让用户先指定新的默认
      if (config.defaultProviderId === id) {
        return { ok: false, code: "conflict", message: "这是默认网关，先把别的网关设为默认再删" };
      }
      // 至少留一个：全删了设置页是一片空白，用户连"新建"的参照都没有
      if (config.providers.length <= 1) {
        return { ok: false, code: "conflict", message: "至少要留一个网关" };
      }
      // 先写配置、确认落盘成功，再删密钥：反过来的话写盘失败会留下
      // "配置还引用着这个网关，密钥文件已经没了"的不可用状态
      writeProvidersConfig(dataDir, {
        providers: config.providers.filter((p) => p.id !== id),
        defaultProviderId: config.defaultProviderId,
      });
      // 删网关顺手删掉它自己的密钥：留着就是永远不会被解开的垃圾密文
      if (current.keyId !== null) secrets.remove(current.keyId);
      return { ok: true };
    },

    setDefaultProvider(id) {
      const config = readProvidersConfig(dataDir);
      if (!config.providers.some((p) => p.id === id)) {
        return { ok: false, code: "not_found", message: "找不到这个网关" };
      }
      writeProvidersConfig(dataDir, { providers: config.providers, defaultProviderId: id });
      return { ok: true };
    },

    testProvider(id) {
      return probe(id);
    },

    testConnection() {
      return probe(null);
    },

    resolve(agent) {
      const config = readProvidersConfig(dataDir);
      const wanted = agent?.providerId ?? null;
      // 指定的网关被删了、或者配置被手改成不认识：退回默认，Bot 不该因为别人的改动直接失效
      const target =
        (wanted === null ? null : config.providers.find((p) => p.id === wanted)) ?? defaultOf(config);
      if (target === null) return null;
      if (target.baseURL === "" || target.model === "" || target.keyId === null) return null;
      const apiKey = secrets.get(target.keyId);
      if (apiKey === null) return null;

      // 模型名：Bot 的覆盖优先；空字符串当成没覆盖（界面清空模型框 = 回到网关默认）
      const model = agent?.model ? agent.model : target.model;

      /*
       * 探测结论（这里不花钱，只是读缓存）。按"网关+密钥+模型"缓存，
       * 键在这里重算一次，和探测那边同一把钥匙。
       */
      const capabilities = readProbeCache(dataDir)[
        capabilityCacheKey(target.id, target.baseURL, keySuffixOf(target), model)
      ];

      /*
       * 已知不支持流式：在 http 这一层把请求改成非流式，拿到整块回包再摊成一条事件
       * （见 capability.nonStreamFetch）。宿主默认按流式发，网关一降级就是整轮对话失败，
       * 所以这一项一旦测准了就必须落到出网的请求上。
       *
       * 只在确定 false 时动手：unknown（没测过、限流、超时）照旧走默认的流式。
       */
      const downgraded = capabilities?.stream === false;

      /*
       * 缓存键要带上网关 id。
       *
       * provider 实例的 id 就是落进 usage_events.provider_id 的那个值（见 turn.ts 的
       * recordUsage），写死成 "gateway" 的话所有用户配置的网关都记成同一家，
       * 用量页"按网关"就只剩一行。两个配置恰好同地址同密钥时也不能共用实例，
       * 否则记账会记到别人头上。
       *
       * 流式档位也要进键：同一个网关从"支持"翻到"不支持"时要换一个实例，
       * 否则重新检测之后仍然用着带旧 fetch 的那个。
       */
      const cacheKey = `${target.id}|${target.baseURL}|${target.keyId}|${downgraded ? "no-stream" : "stream"}`;
      let provider = cached.get(cacheKey);
      if (provider === undefined) {
        provider = createOpenAiCompatibleProvider({
          id: target.id,
          baseURL: target.baseURL,
          apiKey,
          ...(downgraded ? { fetchImpl: nonStreamFetch(doFetch) } : {}),
        });
        cached.set(cacheKey, provider);
      }

      /*
       * 已知不支持工具就摘掉 tools（M3「降级」）。
       *
       * 只在确定 false 时动手：unknown（没测过、限流、超时）照旧带 tools——
       * 宁可让网关再报一次 400，也不能让一个其实支持工具的模型白白失去能力。
       * 两层降级互不干扰：tools 那层改请求内容，stream 那层改 http 形状，可以同时生效。
       */
      return { provider: capabilities === undefined ? provider : gateToolsByCapability(provider, capabilities), model };
    },
  };
}
