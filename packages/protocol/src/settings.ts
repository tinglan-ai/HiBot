import { z } from "zod";

/**
 * 模型接入配置（ADR-0008：网关是唯一入口）。
 *
 * 界面能看到的永远只有"有没有配"和密钥尾号——明文密钥不出宿主进程
 * （《30-工程/05-安全与隐私》§3）。
 */
export const ModelSettings = z.object({
  /** 三项齐全才算配置完成 */
  configured: z.boolean(),
  baseURL: z.string(),
  model: z.string(),
  /** 明文密钥的后 4 位，例如 "ab12"；未配置时为 null */
  keyTail: z.string().nullable(),
  /**
   * 模型是宿主注入的（开发/E2E 的替身），不是用户自己配的网关。
   *
   * 首屏要据此决定弹不弹启动向导：注入的模型本来就能聊，逼用户去填一个
   * 他根本不需要的网关，等于把一个能用的应用挡在门外。
   * 省略 = false：老宿主不认这个字段时行为不变。
   */
  injected: z.boolean().optional(),
});
export type ModelSettings = z.infer<typeof ModelSettings>;

const httpUrl = z
  .string()
  .min(1)
  .max(2000)
  // 只允许 http/https：file:// 之类会被 fetch 当成别的协议，等于给了一个本地文件读取口子
  .refine((v) => /^https?:\/\/\S+$/i.test(v), { message: "地址要以 http:// 或 https:// 开头" });

export const SaveModelSettingsInput = z.object({
  baseURL: httpUrl,
  model: z.string().min(1).max(200),
  /** 不传 = 不改密钥。传了就覆盖（旧密文文件会被删除） */
  apiKey: z.string().min(1).max(4000).optional(),
});
export type SaveModelSettingsInput = z.infer<typeof SaveModelSettingsInput>;

/**
 * 一个网关（provider）。用户可以配多个（公司网关、个人网关各一把 Key），每个 Bot 自己选。
 *
 * 与 ModelSettings 同理，这里只有 keyTail：明文密钥不出宿主进程（《05》§3）。
 */
export const ProviderSettings = z.object({
  id: z.string(),
  name: z.string(),
  baseURL: z.string(),
  model: z.string(),
  /** 明文密钥的后 4 位；未配置时为 null */
  keyTail: z.string().nullable(),
  /** 地址、模型、密钥三者齐全且密钥解得开才算配置完成 */
  configured: z.boolean(),
  /** 默认网关：没单独选网关的 Bot 用它。界面直接看这个标记，不用自己比对 id */
  isDefault: z.boolean(),
});
export type ProviderSettings = z.infer<typeof ProviderSettings>;

export const SaveProviderInput = z.object({
  name: z.string().trim().min(1).max(40),
  baseURL: httpUrl,
  model: z.string().min(1).max(200),
  /** 不传 = 不改密钥。传了就覆盖（旧密文文件会被删除） */
  apiKey: z.string().min(1).max(4000).optional(),
});
export type SaveProviderInput = z.infer<typeof SaveProviderInput>;

/**
 * 生图尺寸档。
 *
 * 只给三档、不给像素值：网关收的是 "1024x1024" 这种串，而用户想的是"要多大"。
 * 换算在宿主做（image-provider.ts），界面与协议只用这三档。
 */
export const IMAGE_SIZES = ["1k", "2k", "4k"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

/**
 * 生图配置（设置 → 生图）。
 *
 * 和对话网关**分开存**（<dataDir>/image.json）：生图是另一个网关，它没有
 * chat/completions，而对话网关没有 images/generations——把两者混在一份配置里，
 * 用户改坏一处会同时废掉聊天和画图。
 *
 * 同样只有 keyTail：明文密钥一步都不出宿主进程（《10-工程/05》§3）。
 */
export const ImageSettings = z.object({
  /** 地址、模型、密钥三者齐全且密钥解得开才算配置完成 */
  configured: z.boolean(),
  baseURL: z.string(),
  model: z.string(),
  size: z.enum(IMAGE_SIZES),
  /** 明文密钥的后 4 位；未配置时为 null */
  keyTail: z.string().nullable(),
});
export type ImageSettings = z.infer<typeof ImageSettings>;

/**
 * 生图图片占了多少磁盘（设置 →「生图」里那行小字）。
 *
 * 内容寻址的图一旦落盘就没有别的路径会删它：会话删了、图重画了，旧文件还在。
 * 把数字显示出来，用户才知道"要不要清一下"。
 */
export const ImageStorage = z.object({
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type ImageStorage = z.infer<typeof ImageStorage>;

/** 「清理未使用的图片」的结果：删了几张、释放多少字节。删失败的不算，如实少报。 */
export const ImagePruneResult = z.object({
  deleted: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative(),
});
export type ImagePruneResult = z.infer<typeof ImagePruneResult>;

export const SaveImageSettingsInput = z.object({
  /**
   * 和网关配置用同一条地址规则：只认 http/https。
   *
   * "能不能真解析成 URL"由宿主再判一次（protocol 这一层没有 URL 全局——它要给渲染器用，
   * 不许拉 dom/node 的类型进来）。两道检查各自有各自的理由，不是重复。
   */
  baseURL: httpUrl,
  model: z.string().min(1).max(200),
  size: z.enum(IMAGE_SIZES),
  /**
   * 不传 = 不改密钥。传了就覆盖（旧密文文件会被删除）。
   *
   * 空串与纯空白都算**非法**（400），不当成"不改"：这一版没有"删掉密钥"的入口，
   * 把"清空输入框"当成 no-op，用户会以为自己已经清掉了，而旧 Key 其实还在用。
   */
  apiKey: z
    .string()
    .min(1)
    .max(4000)
    .refine((v) => v.trim() !== "", { message: "API Key 不能只有空格" })
    .optional(),
});
export type SaveImageSettingsInput = z.infer<typeof SaveImageSettingsInput>;

/** 设置页的网关列表：条目已脱敏，且逐条标好了是不是默认。 */
export const ProviderList = z.object({
  providers: z.array(ProviderSettings),
  defaultProviderId: z.string().nullable(),
});
export type ProviderList = z.infer<typeof ProviderList>;

/** "测试连接"的结果。失败也是 200，让界面统一渲染一条人话。 */
export const ModelTestResult = z.object({
  ok: z.boolean(),
  message: z.string(),
  /**
   * 这次探测花了多少毫秒（HIB-124：用户要判断"网关是慢还是不通"）。
   * 没有发请求的失败（没填地址、找不到网关）没有这个字段——0ms 会假装测过。
   */
  latencyMs: z.number().int().nonnegative().optional(),
});
export type ModelTestResult = z.infer<typeof ModelTestResult>;

/**
 * 一次模型能力探测的结论（POST /settings/providers/:id/probe）。
 *
 * 为什么要探测：用户填的是"一个网关 + 一个模型名"，但有些模型/网关根本不接受
 * `tools` 参数，发过去就是 400 invalid request。界面必须能说出"换个模型"，
 * 而不能把上游那句看不懂的英文原样甩给用户。
 *
 * 没有标准端点可问，所以结论来自**三次极小的真实请求**（先工具、再流式，各约 1 token；
 * 最后一项问思考，max_tokens 给到 64——理由见 host 的 capability.ts），
 * 也因此只能由用户点「检测」触发，绝不自动探测（自动探测 = 悄悄花钱）。
 */
export const ModelCapabilities = z.object({
  embeddings: z.union([z.boolean(), z.literal("unknown")]).default("unknown"),
  embeddingsReason: z.string().optional(),
  /**
   * true = 确认支持工具调用；false = 确认不支持；"unknown" = 不知道。
   *
   * 三态而不是布尔：限流、鉴权失败、网关 5xx、超时这些"探测本身没成功"的情况
   * 一律是 unknown，**不能连坐成"不支持"**——那会让一个其实能调工具的模型
   * 白白失去能力（宿主只在确定 false 时才摘掉 tools）。
   */
  tools: z.union([z.boolean(), z.literal("unknown")]),
  /**
   * 同一个三态，问题是"这条链路接不接受 stream: true"。
   *
   * 为什么要测：宿主默认用流式发请求。网关悄悄把流式降级成整块 JSON 时，
   * 现在的行为是**整轮对话失败**，而用户看到的错误与本轮新加的能力徽标毫无关系。
   * 但探测不到就是 unknown：unknown 照旧走流式，宁可赌一次也不无端降级。
   *
   * 有默认值是为了兼容旧缓存条目（那时只有 tools 一项）：读旧条目得到 unknown，
   * 而不是被误判成"不支持"。
   */
  stream: z.union([z.boolean(), z.literal("unknown")]).default("unknown"),
  /** 给人看的一句话：为什么是这个结论。探测失败时这里就是失败原因 */
  reason: z.string(),
  /** 流式那一项的结论原因。旧宿主/旧缓存里没有这一项 */
  streamReason: z.string().optional(),
  /**
   * 第三项：这个模型会不会吐思考内容（`reasoning_content` / `reasoning`）。
   *
   * 同样是三态，理由与上面两项一样：探测没成功时一律 unknown。`false` 的**唯一作用**
   * 是让界面说一句"这个模型不产思考"——它不改任何出网请求：OpenAI 兼容协议没有统一的
   * "关掉思考"参数（reasoning_effort / enable_thinking 各网关不一样），乱发一个就是 400。
   * 所以 unknown 与 false 在行为上等价，只在徽标上不同。
   *
   * 有默认值是为了兼容旧缓存条目与旧宿主：读不到就是 unknown，绝不当成 false。
   */
  reasoning: z.union([z.boolean(), z.literal("unknown")]).default("unknown"),
  /** 思考那一项的结论原因。旧宿主/旧缓存里没有这一项 */
  reasoningReason: z.string().optional(),
  /** 这次结论是什么时候拿到的（epoch ms）。界面用它显示"几分钟前测的" */
  probedAt: z.number(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilities>;

/**
 * 某个网关能看到的模型清单。
 *
 * fetchedAt 与 fromCache 一起给界面：用户要知道"这是刚问网关要的，还是本机一小时前的"，
 * 否则点开下拉看到少了一个模型会以为网关坏了。
 */
export const ProviderModels = z.object({
  /** 网关 data[].id，已去重、保持返回顺序 */
  models: z.array(z.string()),
  /** 拉取时间（epoch ms） */
  fetchedAt: z.number(),
  /** true = 命中本机缓存，本次没有访问网关 */
  fromCache: z.boolean(),
  /**
   * true = 这次没拉通网关，回的是**上一次成功拉到**的清单（因此一定已经过时）。
   *
   * 与 fromCache 分开：fromCache 说的是"没发请求"，stale 说的是"该发但没发成"。
   * 前者是省了钱，后者是网关那侧出了问题，界面必须说清是哪一种——
   * 把过时清单当成刚拉的清单，用户会以为网关少给了几个模型。
   *
   * 有默认值是为了兼容旧宿主（它们从来不回这个字段）。
   */
  stale: z.boolean().default(false),
  /** 上游失败的人话原因。只有 stale 为 true 时才给，用作悬停说明 */
  staleReason: z.string().optional(),
  embeddings: z.union([z.boolean(), z.literal("unknown")]).default("unknown"),
  embeddingsReason: z.string().optional(),
});
export type ProviderModels = z.infer<typeof ProviderModels>;
