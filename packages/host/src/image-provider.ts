import { join } from "node:path";
import type { ImageSettings, ImageSize, SaveImageSettingsInput } from "@hibot/protocol";
import { createBlobStore, type BlobStore } from "./blobs.js";
import { readImageConfig, writeImageConfig, type ImageConfig } from "./image-config.js";
import type { SecretStore } from "./secrets.js";

/**
 * 生图网关（另一个网关）。
 *
 * 为什么单独一个模块：这个网关只有 POST {baseURL}/images/generations，
 * 它的模型拿去 chat/completions 会直接 400。所以这里既不接对话链路，也不做流式，
 * 只干三件事：读/写配置、发一次生图请求、把图存进内容寻址的 blob。
 */

/** 三档 → 网关要的像素串。写死而不是让调用方传像素：界面上只有 1k/2k/4k 三个选项 */
const SIZE_PIXELS: Record<ImageSize, string> = {
  "1k": "1024x1024",
  "2k": "2048x2048",
  "4k": "4096x4096",
};

/**
 * 生图超时。
 *
 * 绝不能沿用对话那套 15 秒：实测这个网关 1K 一张要 60–120 秒（40 秒时还在下载 body）。
 * 240 秒是"两张慢图"的余量；再长就没意义了——那时用户早就在等一个不会来的结果。
 */
/**
 * 默认超时。**420 秒不是拍脑袋**：2026-11-25 真机实测同一张 1K 图，直连 106 秒、
 * 走应用内 215 秒；隔一天同一台机器又能从 3 KB/s 掉到 28 KB/s。
 * 240 秒那次只差 25 秒就会把一张已经生成好的图丢掉（网关照样计费）。
 * 真正该兜底的是"用户能按停止"（signal 已经接上），超时只是最后一道闸。
 */
const DEFAULT_TIMEOUT_MS = 420_000;

/** 网关报错带进界面的字数上限。错误页有时会塞一整段 HTML 模板 */
const MAX_DETAIL_CHARS = 300;

/**
 * 用户按了「停止」时的说法。
 *
 * 绝不能写成"已取消，没花钱"：请求已经发出去了，网关那边**可能真的已经计费**。
 * 说成没花钱，用户就会照着这句话反复点重画，下一次再去怪账单。
 */
const CANCELLED_MESSAGE = "生图被停止了（网关那边可能已经计费），这张图没有拿到，也没有存下来。";

/**
 * 生图失败。message 已经是**给用户看的人话**（去哪改、要不要等），
 * 不往上抛英文堆栈：工具层会把它原样交给模型，模型再转述给用户。
 */
export class ImageGenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageGenError";
  }
}

export interface ImageProvider {
  /** 界面视图：只有尾号，没有明文 */
  settings(): ImageSettings;
  save(input: SaveImageSettingsInput): ImageSettings;
  /**
   * 生成一张图并把 PNG 存进 blob（id = sha256(内容)）。
   *
   * 为什么 blob 在这里写而不是让工具写：工具拿不到 dataDir（它只认识工作区），
   * 而生成的图必须落在宿主的 blobs-images 下才能被 GET /v1/blobs/<id> 取到。
   * 工具侧用同一份内容算一遍 sha256 就能拼出同一个 id——内容寻址让这件事不需要额外传参。
   *
   * signal：用户点「停止」时由工具层传下来。接上它才算真的能停——网关一张图要一两分钟，
   * 只断模型流的话后台还在接着传（下载 url 那一跳同样是几分钟）。
   */
  generate(input: { prompt: string; size: ImageSize; signal?: AbortSignal }): Promise<{ bytes: Buffer }>;
}

export interface ImageProviderOptions {
  dataDir: string;
  secrets: SecretStore;
  /** 测试注入 */
  fetchImpl?: typeof fetch;
  /** 测试注入，默认 420s（见 DEFAULT_TIMEOUT_MS） */
  timeoutMs?: number;
  /** 测试注入；默认 <dataDir>/blobs-images */
  blobs?: BlobStore;
}

/** 去掉尾斜杠：用户会贴带 / 的地址，拼 /images/generations 时就变成 //images/... */
const normalizeBaseURL = (value: string): string => value.trim().replace(/\/+$/, "");

/**
 * 擦掉可能回显的凭据再截断。
 *
 * 网关的 400 有时会把整条请求（含 Authorization 头）回显在 message 里，而这句会被
 * 渲染到界面上——把密钥送到渲染器正是这一整件事要避免的（《05》§3）。
 */
function sanitize(text: string): string {
  return text
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer ***")
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-***")
    // 控制字符会把一段日志式的消息在卡片里撑成好几行（\p{Cc} = Unicode 的"控制"类）
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, MAX_DETAIL_CHARS);
}

/**
 * 读 body / 下载被掐断时，undici 抛的是 AbortError 或 TimeoutError。
 *
 * 两者都算"按时间或按人结束的"，但**都不是网关的说法**——所以不能当"网关报错"处理。
 */
const isTimeout = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/** 超时那句人话。与"被停止"分开：等 240 秒和按停止是两件事 */
const timeoutMessage = (timeoutMs: number): string =>
  "生图超时了：" +
  String(Math.round(timeoutMs / 1000)) +
  " 秒内没拿到图。这个网关一张图要一两分钟，过一会儿再试。";

/** 从网关的错误体里挖出那句人话：{error:{message}} / {message} / 纯文本都见过 */
async function gatewayMessage(res: Response): Promise<string | null> {
  const raw = await res.text().catch(() => "");
  if (raw.trim() === "") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const flat = sanitize(raw);
    return flat === "" ? null : flat;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const root = parsed as Record<string, unknown>;
  const error = root["error"];
  if (typeof error === "string") return sanitize(error);
  if (typeof error === "object" && error !== null) {
    const message = (error as Record<string, unknown>)["message"];
    if (typeof message === "string") return sanitize(message);
  }
  const message = root["message"];
  return typeof message === "string" ? sanitize(message) : null;
}

/** 把一次非 2xx 变成一句用户能照着做的话 */
async function describeFailure(res: Response): Promise<string> {
  const detail = await gatewayMessage(res);
  const tail = detail === null ? "" : "：" + detail;
  const status = String(res.status);
  if (res.status === 401 || res.status === 403) {
    return "生图网关不认这个密钥（HTTP " + status + "）。到「设置 → 生图」检查 API Key。";
  }
  if (res.status === 404) {
    return (
      "生图网关找不到这个接口（HTTP 404）。地址通常要带 /v1，例如 https://api.example.com/v1。" + tail
    );
  }
  if (res.status === 429) {
    return "生图网关卡在限流（HTTP 429），过一两分钟再试。图没生成，这次不算钱。";
  }
  if (res.status === 400 || res.status === 422) {
    return "生图网关说这个请求不行（HTTP " + status + "）" + tail;
  }
  return "生图网关返回 HTTP " + status + tail;
}

/**
 * 从响应体里取出图片字节。
 *
 * 网关两种形态都见过：data[0].b64_json（直给）与 data[0].url（给个临时链接，
 * 过几小时就失效——所以必须当场下载下来存本地，不能只把 url 记下来）。
 */
async function readImageBytes(
  res: Response,
  download: (url: string) => Promise<Response>,
  timeoutMs: number,
): Promise<Buffer> {
  // 读 body 途中被停止/超时的话，把原因放上去让调用方分辨：吞掉就变成"网关没给图"，
  // 而那是另一回事（一个是钱可能已经花了、一个是被网关糊弄了）
  const body: unknown = await res.json().catch((error: unknown) => {
    if (isTimeout(error)) throw error;
    return null;
  });
  const rawData = typeof body === "object" && body !== null ? (body as { data?: unknown }).data : undefined;
  const data = Array.isArray(rawData) ? (rawData as unknown[]) : [];
  const first = data[0];
  const entry = typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};

  const b64 = entry["b64_json"];
  if (typeof b64 === "string" && b64 !== "") {
    // Buffer.from 会静默忽略非法字符，所以拿长度兜底：解出 0 字节就当没给
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length === 0) {
      throw new ImageGenError("生图网关回的图片数据是空的。再试一次；连着几次都这样就换个 prompt 或模型。");
    }
    return bytes;
  }

  const remote = entry["url"];
  if (typeof remote === "string" && remote !== "") {
    // 只跟 http/https：url 是网关给的，不能让它把我们带进 file:// 或别的协议
    if (!/^https?:\/\//i.test(remote)) {
      throw new ImageGenError("生图网关给的图片地址不是 http(s)，宿主不会去下载它。");
    }
    let file: Response;
    try {
      file = await download(remote);
    } catch (error) {
      if (isTimeout(error)) {
        throw new ImageGenError("图片已经生成，但下载它超时了（" + String(Math.round(timeoutMs / 1000)) + " 秒）。");
      }
      const detail = error instanceof Error ? sanitize(error.message) : String(error);
      throw new ImageGenError("图片已经生成，但下载失败：" + detail);
    }
    if (!file.ok) throw new ImageGenError("图片已经生成，但下载失败（HTTP " + String(file.status) + "）。");
    return Buffer.from(await file.arrayBuffer());
  }

  throw new ImageGenError(
    "生图网关返回里既没有 b64_json 也没有 url，拿不到这张图。把这句话告诉用户，让他确认网关支持 gpt-image 系列。",
  );
}

export function createImageProvider(options: ImageProviderOptions): ImageProvider {
  const { dataDir, secrets } = options;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const blobs = options.blobs ?? createBlobStore(join(dataDir, "blobs-images"));

  /** 地址、模型、密钥三者齐全且解得开，才算"能用"。和网关配置同一口径 */
  const usable = (config: ImageConfig): boolean =>
    config.baseURL !== "" && config.model !== "" && config.keyId !== null && secrets.get(config.keyId) !== null;

  /** 界面视图：只有尾号，没有明文、没有 keyId */
  const toSettings = (config: ImageConfig): ImageSettings => ({
    configured: usable(config),
    baseURL: config.baseURL,
    model: config.model,
    size: config.size,
    keyTail: config.keyTail,
  });

  return {
    settings() {
      return toSettings(readImageConfig(dataDir));
    },

    /**
     * 存配置。顺序与多网关那套一致：**先存新密文 → 再写配置 → 最后删旧密文**。
     *
     * 反过来（先删旧）的话，写盘失败时旧配置还指着一个已经不存在的密钥，
     * 用户刚填的 Key 直接丢了；先写新则最多在写盘失败时多一个孤儿，清理掉即可。
     */
    save(input) {
      const before = readImageConfig(dataDir);
      let keyId = before.keyId;
      let keyTail = before.keyTail;
      let newKeyId: string | null = null;
      let obsoleteKeyId: string | null = null;

      if (input.apiKey !== undefined) {
        const stored = secrets.put(input.apiKey);
        newKeyId = stored.keyId;
        // 每次 put 都是新 UUID，与旧 keyId 必然不同，写完配置再删旧的
        if (before.keyId !== null) obsoleteKeyId = before.keyId;
        keyId = stored.keyId;
        keyTail = stored.tail;
      }

      const next: ImageConfig = {
        baseURL: normalizeBaseURL(input.baseURL),
        model: input.model.trim(),
        size: input.size,
        keyId,
        keyTail,
      };

      try {
        writeImageConfig(dataDir, next);
      } catch (error) {
        if (newKeyId !== null) secrets.remove(newKeyId);
        throw error;
      }
      if (obsoleteKeyId !== null && obsoleteKeyId !== newKeyId) secrets.remove(obsoleteKeyId);
      return toSettings(next);
    },

    async generate(input) {
      // 每次现读配置：用户在设置里改完立刻生效，不用重启
      const config = readImageConfig(dataDir);
      if (config.baseURL === "" || config.model === "") {
        throw new ImageGenError("还没有配置生图网关。到「设置 → 生图」填上网关地址、模型名和 API Key。");
      }
      const apiKey = config.keyId === null ? null : secrets.get(config.keyId);
      if (apiKey === null) {
        throw new ImageGenError("生图网关的 API Key 读不出来了（可能换了机器或账户）。到「设置 → 生图」重新填一次。");
      }

      /**
       * 用户的停止信号与 240 秒超时合成一个：两条路都得能中断这次请求。
       *
       * 为什么不是各给各的：一次生图最多两个 fetch（生成 + 下载 url），
       * 任何一个环节还拿着旧信号，用户在下载阶段按停止就依然停不下来。
       */
      const requested = input.signal;
      const cancelled = (): boolean => requested?.aborted === true;
      // 进来就已经按了停止：一次请求都不发（发出去就可能计费，别让"停止"变成"还是发出去了"）
      if (cancelled()) throw new ImageGenError(CANCELLED_MESSAGE);

      const budget = AbortSignal.timeout(timeoutMs);
      const signal = requested === undefined ? budget : AbortSignal.any([requested, budget]);

      let res: Response;
      try {
        res = await doFetch(config.baseURL + "/images/generations", {
          method: "POST",
          headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            model: config.model,
            prompt: input.prompt,
            n: 1,
            size: SIZE_PIXELS[input.size],
          }),
          signal,
        });
      } catch (error) {
        // 先判停止再判超时：两者都表现为 AbortError，反过来就会对按了停止的用户说
        // "240 秒内没拿到图"——他明明是自己按的，而且钱可能已经花了
        if (cancelled()) throw new ImageGenError(CANCELLED_MESSAGE);
        if (isTimeout(error)) throw new ImageGenError(timeoutMessage(timeoutMs));
        const detail = error instanceof Error ? sanitize(error.message) : String(error);
        throw new ImageGenError("连不上生图网关：" + detail);
      }

      if (!res.ok) throw new ImageGenError(await describeFailure(res));

      let bytes: Buffer;
      try {
        // 下载那一跳用同一个信号：图已经在传了，更得能停
        bytes = await readImageBytes(res, (url) => doFetch(url, { signal }), timeoutMs);
      } catch (error) {
        if (cancelled()) throw new ImageGenError(CANCELLED_MESSAGE);
        if (isTimeout(error)) throw new ImageGenError(timeoutMessage(timeoutMs));
        // readImageBytes 抛的 ImageGenError 已经写好人话（空图 / 下载失败 / 没有图），原样出去
        throw error;
      }

      // 停下之后才到手的字节不落盘：钱可能已经花了，但本地不留一张谁也不知道来历的图
      if (cancelled()) throw new ImageGenError(CANCELLED_MESSAGE);

      // 存进内容寻址 blob：工具返回的 imageUrl 是 /v1/blobs/<sha256>，两边算的是同一份内容
      blobs.put(bytes);
      return { bytes };
    },
  };
}
