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
});
export type ModelTestResult = z.infer<typeof ModelTestResult>;
