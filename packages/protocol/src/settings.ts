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
});
export type ProviderModels = z.infer<typeof ProviderModels>;
