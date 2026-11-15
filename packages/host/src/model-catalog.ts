import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readProvidersConfig, type ProviderConfig } from "./config.js";
import type { SecretStore } from "./secrets.js";

/**
 * 网关模型清单（GET {baseURL}/models）。
 *
 * 为什么不在界面里手填：模型名拼错时，用户要到第一次发消息才知道，
 * 而那次请求可能已经花了钱、也毁掉了"打开就能聊"的第一印象。
 * 清单由宿主代拉：密钥一步都不出宿主进程（《30-工程/05-安全与隐私》§3）。
 */
export interface ModelList {
  /** 去重后的模型 id，保持网关返回的顺序 */
  models: string[];
  /** 这份清单是什么时候从网关拿到的（epoch ms） */
  fetchedAt: number;
  /** true = 直接读的本地缓存，没有发网络请求 */
  fromCache: boolean;
}

export type ModelCatalogErrorCode = "not_found" | "no_key" | "upstream";

/**
 * 清单拉取的失败原因。用错误类型而不是返回联合：
 * 路由层需要把三种原因映射成 404 / 409 / 502，抛错能保证调用方没办法忽略它。
 */
export class ModelCatalogError extends Error {
  readonly code: ModelCatalogErrorCode;

  constructor(code: ModelCatalogErrorCode, message: string) {
    super(message);
    this.name = "ModelCatalogError";
    this.code = code;
  }
}

export interface ModelCatalog {
  /**
   * 某个网关能看到的模型。
   *
   * refresh = true 时绕过缓存（用户在界面上点了「刷新」）；
   * 否则 TTL 内直接回缓存。同一个 providerId + 地址 + 密钥的并发请求共享一次网络调用。
   */
  listModels(providerId: string, options?: { refresh?: boolean }): Promise<ModelList>;
}

export interface ModelCatalogOptions {
  /** 数据目录。缓存落 <dataDir>/models-cache.json（默认 dataDir 就是 ~/.hibot） */
  dataDir: string;
  secrets: SecretStore;
  /** 测试注入；默认 globalThis.fetch */
  fetchImpl?: typeof fetch;
  /** 上游超时，默认 15 秒 */
  timeoutMs?: number;
  /** 缓存有效期，默认 1 小时 */
  ttlMs?: number;
  /** 测试注入；默认 Date.now */
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;

/** 缓存文件名。与 config.json 同目录：备份 dataDir 时一起带走 */
export const MODELS_CACHE_FILE = "models-cache.json";

interface CacheEntry {
  providerId: string;
  baseURL: string;
  /** keyId 的后 8 位：换密钥自动换缓存键，旧条目不再命中 */
  keySuffix: string;
  models: string[];
  fetchedAt: number;
}

/** 文件形状：一个 provider 只留最新一条，删网关后旧条目也会被后续写入顺手清掉 */
interface CacheFile {
  version: 1;
  entries: Record<string, CacheEntry>;
}

/** 缓存键包含 providerId + baseURL + keyId 尾号：改地址、换密钥都会自动失效 */
function cacheKeyOf(providerId: string, baseURL: string, keySuffix: string): string {
  // baseURL 不含 "|"，用这个分隔足够稳定，也方便人打开文件排查
  return `${providerId}|${baseURL}|${keySuffix}`;
}

function keySuffixOf(provider: ProviderConfig): string {
  return provider.keyId === null ? "" : provider.keyId.slice(-8);
}

function readCache(path: string): CacheFile {
  if (!existsSync(path)) return { version: 1, entries: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // 坏 JSON（写到一半被强杀、用户手改坏）当成空缓存：不因为一份缓存起不来
    return { version: 1, entries: {} };
  }
  if (typeof parsed !== "object" || parsed === null) return { version: 1, entries: {} };
  const rawEntries = (parsed as Record<string, unknown>)["entries"];
  if (typeof rawEntries !== "object" || rawEntries === null || Array.isArray(rawEntries)) {
    return { version: 1, entries: {} };
  }

  const entries: Record<string, CacheEntry> = {};
  for (const [key, raw] of Object.entries(rawEntries as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const models = item["models"];
    const fetchedAt = item["fetchedAt"];
    // 一条坏条目只丢自己：别的网关的缓存照样能用
    if (!Array.isArray(models) || !models.every((m) => typeof m === "string")) continue;
    if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) continue;
    entries[key] = {
      providerId: typeof item["providerId"] === "string" ? item["providerId"] : "",
      baseURL: typeof item["baseURL"] === "string" ? item["baseURL"] : "",
      keySuffix: typeof item["keySuffix"] === "string" ? item["keySuffix"] : "",
      models: models.filter((m): m is string => typeof m === "string"),
      fetchedAt,
    };
  }
  return { version: 1, entries };
}

/**
 * 原子写：临时文件 + rename。
 *
 * 进程在写一半被杀时旧缓存仍然完整；临时文件名带随机后缀，
 * 两个网关同时拉清单不会互相踩掉对方的临时文件。
 * 写失败只吞掉：清单已经拿到了，缓存坏了不该让用户看不到模型。
 */
function writeCache(path: string, file: CacheFile): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 临时文件清理失败也不影响主流程 */
    }
  }
}

/** 把上游错误里的密钥擦掉再给人看：有的网关会把带 key 的 URL/请求头写进错误页 */
function sanitizeDetail(text: string, apiKey: string): string {
  const noKey = apiKey === "" ? text : text.split(apiKey).join("***");
  return noKey
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer ***")
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-***")
    .slice(0, 200);
}

/** 网关返回的 OpenAI 兼容形状：只需要 data[].id，别的字段（价格、能力）以后再说 */
function parseModels(body: unknown): string[] {
  const data = typeof body === "object" && body !== null ? (body as Record<string, unknown>)["data"] : undefined;
  if (!Array.isArray(data)) throw new ModelCatalogError("upstream", "网关返回格式不对：没有 data 数组");
  const models: string[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const id = (item as Record<string, unknown>)["id"];
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    // 去重保留第一次出现的顺序：有的聚合网关会把同一个模型列两遍
    if (trimmed !== "" && !models.includes(trimmed)) models.push(trimmed);
  }
  return models;
}

export function createModelCatalog(options: ModelCatalogOptions): ModelCatalog {
  const { dataDir, secrets } = options;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const cachePath = join(dataDir, MODELS_CACHE_FILE);
  /**
   * 同一个缓存键的飞行中请求。
   *
   * 设置面板一打开可能同时触发两条（用户点得急、两个窗口都开着）；
   * 不去重的话网关会被打两次，缓存也会后写覆盖先写。
   */
  const inFlight = new Map<string, Promise<{ models: string[]; fetchedAt: number }>>();

  async function fetchModels(baseURL: string, apiKey: string): Promise<string[]> {
    let res: Response;
    try {
      res = await doFetch(`${baseURL}/models`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // AbortSignal.timeout 的报错是英文 DOMException；界面要的是人话
      if (error instanceof Error && error.name === "TimeoutError") {
        const limit = timeoutMs < 1000 ? `${timeoutMs} 毫秒` : `${Math.round(timeoutMs / 1000)} 秒`;
        throw new ModelCatalogError("upstream", `网关没有响应（超过 ${limit}）`);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new ModelCatalogError("upstream", sanitizeDetail(`连不上网关：${detail}`, apiKey));
    }

    if (!res.ok) {
      // 不搬上游响应体：有的网关会把请求头（含 key）原样回显在错误页里
      throw new ModelCatalogError("upstream", `网关返回 HTTP ${res.status}`);
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new ModelCatalogError("upstream", "网关返回的不是 JSON");
    }
    return parseModels(body);
  }

  return {
    async listModels(providerId, listOptions = {}) {
      const config = readProvidersConfig(dataDir);
      const provider = config.providers.find((p) => p.id === providerId);
      if (provider === undefined) throw new ModelCatalogError("not_found", "找不到这个网关");
      if (provider.baseURL === "") throw new ModelCatalogError("no_key", "还没填网关地址");
      const apiKey = provider.keyId === null ? null : secrets.get(provider.keyId);
      if (apiKey === null) throw new ModelCatalogError("no_key", "还没填 API Key");

      const key = cacheKeyOf(providerId, provider.baseURL, keySuffixOf(provider));
      const at = now();

      if (listOptions.refresh !== true) {
        const cached = readCache(cachePath).entries[key];
        if (cached !== undefined && at - cached.fetchedAt < ttlMs) {
          return { models: cached.models, fetchedAt: cached.fetchedAt, fromCache: true };
        }
      }

      const pending = inFlight.get(key);
      if (pending !== undefined) {
        const result = await pending;
        return { ...result, fromCache: false };
      }

      const flight = (async () => {
        const models = await fetchModels(provider.baseURL, apiKey);
        const fetchedAt = now();
        // 重新读一遍再合并：另一个网关可能刚写完自己的条目，不能整份覆盖掉
        const file = readCache(cachePath);
        const nextEntries = Object.fromEntries(
          Object.entries(file.entries).filter(([, entry]) => entry.providerId !== providerId),
        );
        nextEntries[key] = {
          providerId,
          baseURL: provider.baseURL,
          keySuffix: keySuffixOf(provider),
          models,
          fetchedAt,
        };
        writeCache(cachePath, { version: 1, entries: nextEntries });
        return { models, fetchedAt };
      })();

      inFlight.set(key, flight);
      try {
        const result = await flight;
        return { ...result, fromCache: false };
      } finally {
        inFlight.delete(key);
      }
    },
  };
}
