import { createOpenAiCompatibleProvider } from "@hibot/llm";
import type { LlmProvider } from "@hibot/llm";
import type { ModelSettings, SaveModelSettingsInput } from "@hibot/protocol";
import { readModelConfig, writeModelConfig, type ModelConfig } from "./config.js";
import type { SecretStore } from "./secrets.js";

export interface ResolvedModel {
  provider: LlmProvider;
  model: string;
}

export interface ModelRuntime {
  /** 给界面的脱敏视图：没有明文密钥，只有尾号 */
  settings(): ModelSettings;
  save(input: SaveModelSettingsInput): ModelSettings;
  /** 配置完整且密钥能解出来才有值；否则 null，由调用方决定怎么提示 */
  resolve(): ResolvedModel | null;
  /** 真发一次 HTTP 看通不通。失败也返回结果，不抛。 */
  testConnection(): Promise<{ ok: boolean; message: string }>;
}

export interface ModelRuntimeOptions {
  dataDir: string;
  secrets: SecretStore;
  /** 测试注入 */
  fetchImpl?: typeof fetch;
  /** 测试注入，默认 10s */
  testTimeoutMs?: number;
}

/**
 * 把"配置文件 + 密钥库 + 适配器"串成一个东西。
 *
 * 关键点：**每次发消息都重新 resolve**，所以用户在设置里改完立刻生效，
 * 不需要重启应用，也不需要宿主重建。provider 实例按配置指纹缓存。
 */
/** 配置 → 界面视图。只有尾号，没有明文（《05》§3）。 */
function toSettings(config: ModelConfig, hasKey: boolean): ModelSettings {
  return {
    configured: hasKey && config.baseURL !== "" && config.model !== "",
    baseURL: config.baseURL,
    model: config.model,
    keyTail: config.keyTail,
  };
}

export function createModelRuntime(options: ModelRuntimeOptions): ModelRuntime {
  const { dataDir, secrets } = options;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  let cached: { key: string; provider: LlmProvider } | null = null;

  return {
    settings() {
      const config = readModelConfig(dataDir);
      const hasKey = config.keyId !== null && secrets.get(config.keyId) !== null;
      return toSettings(config, hasKey);
    },

    save(input) {
      const before = readModelConfig(dataDir);
      let keyId = before.keyId;
      let keyTail = before.keyTail;

      if (input.apiKey !== undefined) {
        const stored = secrets.put(input.apiKey);
        // 先存新的再删旧的：中途崩溃最多多一个孤儿密文，不会出现"配置指向已删除的密钥"
        if (before.keyId !== null) secrets.remove(before.keyId);
        keyId = stored.keyId;
        keyTail = stored.tail;
      }

      const next: ModelConfig = {
        baseURL: input.baseURL.trim().replace(/\/+$/, ""),
        model: input.model.trim(),
        keyId,
        keyTail,
      };
      writeModelConfig(dataDir, next);
      return toSettings(next, keyId !== null);
    },

    resolve() {
      const config = readModelConfig(dataDir);
      if (config.baseURL === "" || config.model === "" || config.keyId === null) return null;
      const apiKey = secrets.get(config.keyId);
      if (apiKey === null) return null;

      const key = `${config.baseURL}|${config.model}|${config.keyId}`;
      if (cached === null || cached.key !== key) {
        cached = {
          key,
          provider: createOpenAiCompatibleProvider({ id: "gateway", baseURL: config.baseURL, apiKey }),
        };
      }
      return { provider: cached.provider, model: config.model };
    },

    async testConnection() {
      const config = readModelConfig(dataDir);
      if (config.baseURL === "") return { ok: false, message: "还没填网关地址" };
      const apiKey = config.keyId === null ? null : secrets.get(config.keyId);
      if (apiKey === null) return { ok: false, message: "还没填 API Key" };

      try {
        // 用 /models 探测而不是 /chat/completions：不花 token，也能同时验证地址和密钥
        const res = await doFetch(`${config.baseURL}/models`, {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(options.testTimeoutMs ?? 10_000),
        });
        if (!res.ok) {
          return {
            ok: false,
            message: res.status === 401 || res.status === 403 ? `密钥不对（HTTP ${res.status}）` : `网关返回 HTTP ${res.status}`,
          };
        }
        const body = (await res.json().catch(() => null)) as { data?: unknown[] } | null;
        const count = Array.isArray(body?.data) ? body.data.length : 0;
        return { ok: true, message: count > 0 ? `连上了，这个 Key 能看到 ${count} 个模型` : "连上了" };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, message: `连不上：${detail}` };
      }
    },
  };
}
