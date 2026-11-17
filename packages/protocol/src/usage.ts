import { z } from "zod";

/**
 * 用量与花费（M3「可靠」第一块）。
 *
 * 三个问题：这周花了多少、哪个 Bot 最贵、这个任务用了多少 token。
 * 唯一的数据来源是网关自己在流末尾回的 usage——它是**用量**的事实，但不是**账单**：
 * 用户走的是自己的网关，折扣、缓存价、批量价都由供应商那边算。所以这里所有的钱
 * 都带着 estimated 标记，界面必须写「估算」。
 */
export const UsageGroupBy = z.enum(["day", "agent"]);
export type UsageGroupBy = z.infer<typeof UsageGroupBy>;

/** 一组（或全部）用量的合计。costUsd 是折算出来的估算值，不是账单 */
export const UsageTotals = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type UsageTotals = z.infer<typeof UsageTotals>;

export const UsageGroup = UsageTotals.extend({
  /** day = 本地日期（YYYY-MM-DD）；agent = Bot id（来源未知时为 "unknown"） */
  key: z.string(),
  /** 直接给界面用的名字：日期原文或 Bot 名。渲染器不再拼一遍，否则两处口径会漂 */
  label: z.string(),
});
export type UsageGroup = z.infer<typeof UsageGroup>;

export const UsageResponse = z.object({
  total: UsageTotals,
  /** 没有数据时是空数组而不是 404：新装的应用本来就没有用量 */
  groups: UsageGroup.array(),
  groupBy: UsageGroupBy,
  currency: z.literal("USD"),
  /** 恒为 true。字段存在是为了让"这是估算"这件事跟着数据走，而不是只写在界面文案里 */
  estimated: z.literal(true),
});
export type UsageResponse = z.infer<typeof UsageResponse>;

/** 一句必须出现在界面上的话：钱是估的，账单在供应商那边 */
export const USAGE_ESTIMATE_NOTE = "按网关返回的 usage 估算，实际账单以供应商为准。";

/**
 * 每百万 token 的美元单价，输入 / 输出分开——市面上所有定价表都是这个形状。
 * 表里没有的模型走 DEFAULT_MODEL_PRICE，宁可给一个中位档也不给 0：
 * 显示 $0 会让人以为这个模型免费。
 */
export interface TokenPrice {
  readonly input: number;
  readonly output: number;
}
export type UsagePriceTable = Readonly<Record<string, TokenPrice>>;

/**
 * 内置价格表（USD / 百万 token）。
 *
 * 来源：各家 2025 年的公开标价（OpenAI / Anthropic / Google / DeepSeek / 阿里 / 月之暗面 / 智谱），
 * 抄的是列表价、不是协议价。它只服务「估算」：改价了我们不会知道，用户贴自己的网关时
 * 单价也可能完全不同。要准，就得让用户自己填表——那是以后的事，现在先把"量"记对。
 *
 * 匹配用最长前缀：gpt-4o-2024-08-06 命中 "gpt-4o"，gpt-4o-mini 命中更长的那条。
 */
export const DEFAULT_PRICE_TABLE: UsagePriceTable = {
  // OpenAI
  "gpt-4o": { input: 2.5, output: 10 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4.1": { input: 2, output: 8 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4 },
  o3: { input: 2, output: 8 },
  "o4-mini": { input: 1.1, output: 4.4 },
  // Anthropic
  "claude-3-5-haiku": { input: 0.8, output: 4 },
  "claude-3-5-sonnet": { input: 3, output: 15 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-opus-4": { input: 15, output: 75 },
  // Google
  "gemini-2.0-flash": { input: 0.1, output: 0.4 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10 },
  // DeepSeek
  "deepseek-chat": { input: 0.27, output: 1.1 },
  "deepseek-reasoner": { input: 0.55, output: 2.19 },
  // 阿里 / 月之暗面 / 智谱：国内网关最常见的那几个
  "qwen-max": { input: 1.6, output: 6.4 },
  "qwen-plus": { input: 0.4, output: 1.2 },
  "moonshot-v1-8k": { input: 1.7, output: 1.7 },
  "glm-4-plus": { input: 7, output: 7 },
};

/** 表里没有的模型按中位档估：2 / 8 大致是"主力对话模型"的价位 */
export const DEFAULT_MODEL_PRICE: TokenPrice = { input: 2, output: 8 };

const tokenFormatter = new Intl.NumberFormat("zh-CN");

/**
 * token 数的展示口径。
 *
 * 与金额的格式化一起放在协议里：设置区和任务详情都要显示同一组数字，
 * 各写一份的话，某天只改了其中一边（一处 <$0.01、一处 $0.00）用户会以为哪里错了。
 */
export function formatUsageTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  return tokenFormatter.format(Math.round(tokens));
}

/**
 * 金额（美元）的展示口径。
 *
 * 量很小的时候不给 "$0.00"：那句话的意思是"免费"，而真相是"花了，只是不到一分钱"。
 * 有量就至少显示 <$0.01。没有量（或坏值）才是 $0。
 */
export function formatUsageCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}
