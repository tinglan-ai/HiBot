import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelCapabilities } from "@hibot/protocol";
import {
  type ProbeResponse,
  capabilityCacheKey,
  classifyProbe,
  classifyReasoningProbe,
  classifyStreamProbe,
  probeReasoningRequestBody,
  probeRequestBody,
  probeStreamRequestBody,
} from "./capability.js";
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
  /**
   * true = 这次该问网关但没问成，回的是上一次成功拉到的清单（一定已经过时）。
   *
   * 与 fromCache 是两件事：fromCache 是"省了这次请求"，stale 是"请求失败了"。
   * 只有 stale 时界面才需要解释"为什么这是旧的"。
   */
  stale: boolean;
  /** 上游失败的原因（人话，已擦过密钥）。stale 为 true 时才有 */
  staleReason?: string;
  embeddings?: boolean | "unknown";
  embeddingsReason?: string;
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
  peekCapabilities?(providerId: string): { embeddings: boolean | "unknown"; embeddingsReason?: string } | null;
  /**
   * 某个网关能看到的模型。
   *
   * refresh = true 时绕过缓存（用户在界面上点了「刷新」）；
   * 否则 TTL 内直接回缓存。同一个 providerId + 地址 + 密钥的并发请求共享一次网络调用。
   */
  listModels(providerId: string, options?: { refresh?: boolean }): Promise<ModelList>;
  /**
   * 探测这个网关+模型支不支持工具调用。
   *
   * 会真的发三次极小的 chat/completions（先 tools、再 stream，各约 1 token；
   * 最后问 reasoning，max_tokens=64，理由见 capability.ts），
   * 所以只由用户点「检测」触发，24 小时内的结论直接回缓存（refresh=true 强制重测）。
   * 探测失败一律回 unknown，不抛错——"测不出来"不是一个需要用户处理的错误。
   */
  probeCapabilities(providerId: string, options?: { refresh?: boolean }): Promise<ModelCapabilities>;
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
  /** 能力探测结论的有效期，默认 24 小时：换模型/换网关会被缓存键隔开，不会串味 */
  probeTtlMs?: number;
  /** 测试注入；默认 Date.now */
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
/** 探测结论比模型清单更"贵"（真的花了三次请求），缓存久一点，用户重开设置不必再花钱 */
const DEFAULT_PROBE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 问思考那一项时，保留多少字响应体。
 *
 * 判据是"回包里有没有 reasoning_content"，而这个字段在 OpenAI 兼容回包里常排在
 * id/object/created/model 与 content 之后——200 字（错误文案的量）会把正常回包截碎，
 * 把"有思考"读成"没有思考"。64 token 的思考加上头部元数据远不到 8KB，
 * 再长就说明网关回了异常大的东西，不值得为它留内存。
 */
const REASONING_BODY_LIMIT = 8_000;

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
  /**
   * 能力探测结论，键带 `probe:` 前缀（见 capabilityCacheKey）。
   *
   * 与模型清单同一份文件、不同分区：清单写入时整份重写文件，两边各写一个键
   * 才不会互相覆盖；也省得再多一个"这份缓存是什么"的文件要备份/清理。
   */
  probes: Record<string, ModelCapabilities>;
}

/** 缓存键包含 providerId + baseURL + keyId 尾号：改地址、换密钥都会自动失效 */
function cacheKeyOf(providerId: string, baseURL: string, keySuffix: string): string {
  // baseURL 不含 "|"，用这个分隔足够稳定，也方便人打开文件排查
  return `${providerId}|${baseURL}|${keySuffix}`;
}

/**
 * 缓存键里的密钥指纹：换密钥自动失效，但文件里看不到明文。
 *
 * 导出给 model-runtime 用：它要在发请求前按同一把键查探测结论，
 * 两边各写一份切片规则迟早会不一致，然后缓存就永远命中不了。
 */
export function keySuffixOf(provider: ProviderConfig): string {
  return provider.keyId === null ? "" : provider.keyId.slice(-8);
}

const emptyCache = (): CacheFile => ({ version: 1, entries: {}, probes: {} });

/** 一条坏结论只丢自己：别的网关的探测结果照样能用 */
function parseProbes(raw: unknown): Record<string, ModelCapabilities> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const probes: Record<string, ModelCapabilities> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const item = value as Record<string, unknown>;
    const tools = item["tools"];
    const stream = item["stream"];
    const streamReason = item["streamReason"];
    const reasoning = item["reasoning"];
    const reasoningReason = item["reasoningReason"];
    const embeddings = item["embeddings"];
    const embeddingsReason = item["embeddingsReason"];
    const reason = item["reason"];
    const probedAt = item["probedAt"];
    if (tools !== true && tools !== false && tools !== "unknown") continue;
    if (typeof reason !== "string" || typeof probedAt !== "number" || !Number.isFinite(probedAt)) continue;
    probes[key] = {
      tools: tools === true || tools === false ? tools : "unknown",
      /*
       * 旧缓存条目只有 tools（上一版探测只测了这一项）。
       *
       * 缺了就当 unknown，绝不能当 false：false 会让宿主把整轮对话改成非流式，
       * 等于因为"这一项还没测过"而替用户改掉默认行为。
       */
      stream: stream === true || stream === false ? stream : "unknown",
      /*
       * 第三项同样是"缺了就当不知道"。它与 stream 的区别是 false 不改变任何行为
       * （没有统一参数可以关掉思考），所以旧条目读成 unknown 只是徽标少了一枚结论。
       */
      reasoning: reasoning === true || reasoning === false ? reasoning : "unknown",
      embeddings: embeddings === true || embeddings === false ? embeddings : "unknown",
      reason,
      ...(typeof streamReason === "string" ? { streamReason } : {}),
      ...(typeof reasoningReason === "string" ? { reasoningReason } : {}),
      ...(typeof embeddingsReason === "string" ? { embeddingsReason } : {}),
      probedAt,
    };
  }
  return probes;
}

function readCache(path: string): CacheFile {
  if (!existsSync(path)) return emptyCache();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // 坏 JSON（写到一半被强杀、用户手改坏）当成空缓存：不因为一份缓存起不来
    return emptyCache();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyCache();
  const probes = parseProbes((parsed as Record<string, unknown>)["probes"]);
  const rawEntries = (parsed as Record<string, unknown>)["entries"];
  if (typeof rawEntries !== "object" || rawEntries === null || Array.isArray(rawEntries)) {
    return { version: 1, entries: {}, probes };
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
  return { version: 1, entries, probes };
}

/**
 * 同步读探测结论（不访问网络、不花钱）。
 *
 * 为什么必须同步：model-runtime 的 resolve() 是同步的，而"要不要带 tools"
 * 得在发请求之前定下来。探测本身（异步、花钱）只能由用户点「检测」触发，
 * 这里只是把已经测好的结论捞出来。
 */
export function readProbeCache(dataDir: string): Record<string, ModelCapabilities> {
  return readCache(join(dataDir, MODELS_CACHE_FILE)).probes;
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

/**
 * 只读响应开头的一块就断开。
 *
 * 探测要的证据是"响应头/首字节是不是事件流"，而一条真的事件流可能持续很久：
 * 把它读完等于让一次探测有挂住的风险。读到第一块就 cancel 掉——
 * 判定够用了，也不会让设置页卡在一个迟迟不结束的网关上。
 */
async function readHead(res: Response): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  try {
    const { value } = await reader.read();
    return value === undefined ? "" : new TextDecoder().decode(value);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * 把上游错误里的密钥擦掉再给人看：有的网关会把带 key 的 URL/请求头写进错误页。
 *
 * limit 默认 200（错误文案只截一段就够）。思考那一项要更大的一截——见 probeRequest。
 */
function sanitizeDetail(text: string, apiKey: string, limit = 200): string {
  const noKey = apiKey === "" ? text : text.split(apiKey).join("***");
  return noKey
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer ***")
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-***")
    .slice(0, limit);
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
  const probeTtlMs = options.probeTtlMs ?? DEFAULT_PROBE_TTL_MS;
  const now = options.now ?? Date.now;
  const cachePath = join(dataDir, MODELS_CACHE_FILE);
  function cachedEmbedding(key: string): { embeddings: boolean | "unknown"; embeddingsReason?: string } {
    const value = readCache(cachePath).probes[key];
    return value === undefined ? { embeddings: "unknown" } : {
      embeddings: value.embeddings ?? "unknown",
      ...(value.embeddingsReason === undefined ? {} : { embeddingsReason: value.embeddingsReason }),
    };
  }

  /**
   * 发一次真实但极小的探测请求。
   *
   * 判结论的是 capability.ts 里的纯函数，这里只负责"把请求发出去、把响应拿回来"，
   * 顺手擦掉可能被网关回显的密钥（有的网关真会把请求头写进错误页）。
   *
   * read 由调用方给：工具探测要整段响应体，流式探测只读开头一块就断开
   * （见 readHead）。拿不到响应时统一报 status: 0，让分类函数按现状说人话。
   */
  async function probeRequest(
    baseURL: string,
    apiKey: string,
    body: Record<string, unknown>,
    read: (res: Response) => Promise<string>,
    /*
     * 保留多少字。默认 200 只够装错误文案；问思考那一项要更大——它的判据是
     * "回包里有没有那个字段"，而 reasoning_content 常排在 id/object/created/model
     * 与 content 之后，一段正常的 64 token 回包轻松越过 200 字。截碎了就会把
     * "有思考"读成"没有思考"，那是这条探测最不该犯的错。
     */
    bodyLimit = 200,
  ): Promise<ProbeResponse & { contentType: string }> {
    let res: Response;
    try {
      res = await doFetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // 没有响应就没有状态码：交给分类函数按 "status: 0" 判成 unknown 并给出人话原因
      if (error instanceof Error && error.name === "TimeoutError") {
        const limit = timeoutMs < 1000 ? `${timeoutMs} 毫秒` : `${Math.round(timeoutMs / 1000)} 秒`;
        return { status: 0, bodyText: `网关没有响应（超过 ${limit}）`, contentType: "" };
      }
      const detail = error instanceof Error ? error.message : String(error);
      return { status: 0, bodyText: sanitizeDetail(`连不上网关：${detail}`, apiKey), contentType: "" };
    }
    const bodyText = sanitizeDetail(await read(res).catch(() => ""), apiKey, bodyLimit);
    return { status: res.status, bodyText, contentType: res.headers.get("content-type") ?? "" };
  }

  /**
   * 三项能力，三次极小的请求。
   *
   * 顺序固定：先 tools（既有判定一字不动），再 stream，最后 reasoning。
   * 分成三次而不是一次带全：网关拒绝时才能分清是哪一项的问题——一次带全的请求被拒，
   * 用户仍然不知道是该换模型还是该换个网关。第三种"思考"尤其不能与 tools 合在一起：
   * 它问的是"模型会不会吐思考字段"，一旦夹带工具，网关的 400 就同时否掉两件事。
   */
  async function fetchCapabilities(baseURL: string, apiKey: string, model: string): Promise<ModelCapabilities> {
    const toolsResponse = await probeRequest(baseURL, apiKey, probeRequestBody(model), (res) => res.text());
    const streamResponse = await probeRequest(
      baseURL,
      apiKey,
      probeStreamRequestBody(model),
      // 2xx 才是"可能是事件流"，只读开头；错误响应要整段，判词在响应体里
      (res) => (res.ok ? readHead(res) : res.text()),
    );
    /*
     * 第三项要整段响应体：判据就是"回包里有没有那个字段"。它是非流式的（stream:false），
     * 而 max_tokens 给了 64——不读完就可能只拿到半截 JSON，把"有思考"判成"没有"。
     */
    const reasoningResponse = await probeRequest(
      baseURL,
      apiKey,
      probeReasoningRequestBody(model),
      (res) => res.text(),
      REASONING_BODY_LIMIT,
    );
    let embeddingsResponse: ProbeResponse;
    try {
      const response = await doFetch(`${baseURL}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: "hibot probe" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      embeddingsResponse = { status: response.status, bodyText: sanitizeDetail(await response.text().catch(() => ""), apiKey) };
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError"
        ? `网关没有响应（超过 ${Math.round(timeoutMs / 1000)} 秒）`
        : sanitizeDetail(`连不上网关：${error instanceof Error ? error.message : String(error)}`, apiKey);
      embeddingsResponse = { status: 0, bodyText: reason };
    }
    const embeddingResult: Pick<ModelCapabilities, "embeddings" | "embeddingsReason"> = embeddingsResponse.status >= 200 && embeddingsResponse.status < 300
      ? { embeddings: true, embeddingsReason: "网关接受 embeddings 请求" }
      : embeddingsResponse.status >= 400 && embeddingsResponse.status < 500
        ? { embeddings: false, embeddingsReason: `网关不支持 embeddings（HTTP ${embeddingsResponse.status}）` }
        : { embeddings: "unknown", embeddingsReason: embeddingsResponse.status === 0 ? embeddingsResponse.bodyText : `网关响应异常（HTTP ${embeddingsResponse.status}）` };
    const at = now();
    return {
      ...classifyProbe(toolsResponse, at),
      ...classifyStreamProbe(streamResponse),
      ...classifyReasoningProbe(reasoningResponse),
      ...embeddingResult,
    };
  }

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

  /**
   * 拉清单失败时的退路：把 TTL 过期的旧条目原样交出去，并标上 stale。
   *
   * 为什么值得退回旧清单：模型清单只是"帮你少打字"的辅助，而网关一次抖动
   * （5xx、超时、被限流）会让一个**正在用的**模型名从下拉里消失——那一刻用户
   * 唯一的出路变成"凭记忆手敲模型名"，比给一份明确标注过时、带失败原因的清单更糟。
   *
   * 两条边界：
   * 1. **refresh=true 不退回**。用户点「刷新」就是要求"现在真的问一次"，
   *    拿旧清单冒充刷新结果，正是这类提示最常犯的谎；
   * 2. 压根没有旧条目时不退回，那种情况本来就应该 502（界面有错误态与重试）。
   *
   * 失败不写缓存：写进去就等于把"网关挂了"这件事记成了"这个网关只有这几个模型"。
   */
  function staleFallback(key: string, error: unknown, refresh: boolean): ModelList | null {
    if (refresh) return null;
    const cached = readCache(cachePath).entries[key];
    if (cached === undefined) return null;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      models: cached.models,
      fetchedAt: cached.fetchedAt,
      fromCache: true,
      stale: true,
      staleReason: reason,
    };
  }

  return {
    peekCapabilities(providerId) {
      const provider = readProvidersConfig(dataDir).providers.find((candidate) => candidate.id === providerId);
      if (provider === undefined) return null;
      return cachedEmbedding(capabilityCacheKey(providerId, provider.baseURL, keySuffixOf(provider), provider.model));
    },
    async listModels(providerId, listOptions = {}) {
      const refresh = listOptions.refresh === true;
      const config = readProvidersConfig(dataDir);
      const provider = config.providers.find((p) => p.id === providerId);
      if (provider === undefined) throw new ModelCatalogError("not_found", "找不到这个网关");
      if (provider.baseURL === "") throw new ModelCatalogError("no_key", "还没填网关地址");
      const apiKey = provider.keyId === null ? null : secrets.get(provider.keyId);
      if (apiKey === null) throw new ModelCatalogError("no_key", "还没填 API Key");

      const key = cacheKeyOf(providerId, provider.baseURL, keySuffixOf(provider));
      const probeKey = capabilityCacheKey(providerId, provider.baseURL, keySuffixOf(provider), provider.model);
      const embeddingStatus = (): Pick<ModelList, "embeddings" | "embeddingsReason"> => cachedEmbedding(probeKey);
      const at = now();

      if (!refresh) {
        const cached = readCache(cachePath).entries[key];
        if (cached !== undefined && at - cached.fetchedAt < ttlMs) {
          return { models: cached.models, fetchedAt: cached.fetchedAt, fromCache: true, stale: false, ...embeddingStatus() };
        }
      }

      const pending = inFlight.get(key);
      if (pending !== undefined) {
        // 同一个飞行中请求可能失败：等它的一方也享受同一条退路，否则两条并发路径的结论会不一样
        try {
          const result = await pending;
          return { ...result, fromCache: false, stale: false, ...embeddingStatus() };
        } catch (error) {
          const fallback = staleFallback(key, error, refresh);
          if (fallback !== null) return fallback;
          throw error;
        }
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
        // 清单与探测结论同一份文件：写清单时把探测分区原样带回去，否则点一次「刷新」就把探测结果抹了
        writeCache(cachePath, { version: 1, entries: nextEntries, probes: file.probes });
        return { models, fetchedAt };
      })();

      inFlight.set(key, flight);
      try {
        const result = await flight;
        return { ...result, fromCache: false, stale: false, ...embeddingStatus() };
      } catch (error) {
        const fallback = staleFallback(key, error, refresh);
        if (fallback !== null) return fallback;
        throw error;
      } finally {
        inFlight.delete(key);
      }
    },

    async probeCapabilities(providerId, probeOptions = {}) {
      const config = readProvidersConfig(dataDir);
      const provider = config.providers.find((p) => p.id === providerId);
      if (provider === undefined) throw new ModelCatalogError("not_found", "找不到这个网关");
      const at = now();
      // 配置不全不是"探测失败"，是一个还得先补的前提：说清楚缺哪一项，别让用户以为网关坏了
      if (provider.baseURL === "") {
        return { tools: "unknown", stream: "unknown", reasoning: "unknown", embeddings: "unknown", reason: "还没填网关地址", probedAt: at };
      }
      const apiKey = provider.keyId === null ? null : secrets.get(provider.keyId);
      if (apiKey === null) {
        return { tools: "unknown", stream: "unknown", reasoning: "unknown", embeddings: "unknown", reason: "还没填 API Key", probedAt: at };
      }

      const key = capabilityCacheKey(providerId, provider.baseURL, keySuffixOf(provider), provider.model);
      if (probeOptions.refresh !== true) {
        const cached = readCache(cachePath).probes[key];
        if (cached !== undefined && at - cached.probedAt < probeTtlMs) return cached;
      }

      const capabilities = await fetchCapabilities(provider.baseURL, apiKey, provider.model);
      /*
       * 只缓存确定的结论。
       *
       * unknown（限流、超时、5xx）写进缓存的话，用户把额度充上之后仍会在 24 小时里
       * 看到"未检测"，而这类结论对降级没有任何用处——它本来就等于默认行为。
       * 三项各判各的：只要有一项测准了就值得存下来（其余读回来仍是 unknown）。
       */
      if (
        capabilities.tools !== "unknown" ||
        capabilities.stream !== "unknown" ||
        capabilities.reasoning !== "unknown"
      ) {
        const file = readCache(cachePath);
        writeCache(cachePath, {
          version: 1,
          entries: file.entries,
          probes: { ...file.probes, [key]: capabilities },
        });
      }
      return capabilities;
    },
  };
}
