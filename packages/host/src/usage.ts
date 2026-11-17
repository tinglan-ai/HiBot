import {
  DEFAULT_MODEL_PRICE,
  DEFAULT_PRICE_TABLE,
  type TokenPrice,
  type UsageGroup,
  type UsageGroupBy,
  type UsagePriceTable,
  type UsageTotals,
} from "@hibot/protocol";
import type { createUsageRepo } from "@hibot/store";

/**
 * 用量这一块的宿主入口：仓储类型 + 计费/汇总纯函数。
 *
 * app.ts 与 turn.ts 只认这个模块：一个要写一条用量，一个要出汇总。
 * 类型放在这里而不是 ports.ts，是因为 ports.ts 是"所有仓储的类型清单"，
 * 而这块的读写口径（纯函数怎么折算、分组怎么排）只有这里说了算，放一处更好改。
 */
export type UsageRepo = ReturnType<typeof createUsageRepo>;

/**
 * 参与统计的一条用量。
 *
 * 字段对坏值宽松：网关回什么我们控制不了，history 里也可能有早期写进去的脏行。
 * 但**汇总**绝不能因此变成 NaN——一个 NaN 会让整张表显示 NaN tokens / $NaN，
 * 用户看到的不是"有一条数据有问题"，而是"这个功能坏了"。
 */
export interface UsageSample {
  createdAt: number;
  agentId: string | null;
  model: string;
  promptTokens: number;
  completionTokens: number;
}

/** 来源未知（没有 agent_id 的历史数据）的 Bot 分组键 */
const UNKNOWN_AGENT_KEY = "unknown";

/** 金额保留 6 位小数：再往后是浮点噪声；界面只显示到分 */
const roundUsd = (value: number): number => (Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : 0);

/** 负数 / NaN / 缺字段一律按 0（见 UsageSample 的注释） */
const safeTokens = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;

const safePrice = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * 模型名 → 单价。
 *
 * 先精确匹配，再最长前缀匹配：网关回来的模型名常带日期或区域前缀
 * （gpt-4o-2024-08-06、anthropic.claude-3-5-sonnet-20241022），精确找不着
 * 就一路退回到"表里没有"，那样每个模型都成了默认价，估出来的钱比实际差一个量级。
 */
function lookupPrice(model: string, table: UsagePriceTable): TokenPrice | undefined {
  const key = model.trim().toLowerCase();
  if (key === "") return undefined;
  const exact = table[key];
  if (exact !== undefined) return exact;
  let bestKey: string | undefined;
  for (const candidate of Object.keys(table)) {
    if (!key.startsWith(candidate)) continue;
    if (bestKey === undefined || candidate.length > bestKey.length) bestKey = candidate;
  }
  return bestKey === undefined ? undefined : table[bestKey];
}

/** 这个模型按哪档单价估。表里没有的走默认档（宁可估个数，也不显示 $0 谎称免费） */
export function priceFor(model: string, table: UsagePriceTable = DEFAULT_PRICE_TABLE): TokenPrice {
  return lookupPrice(model, table) ?? DEFAULT_MODEL_PRICE;
}

/**
 * 一条用量的估算花费（美元）。
 *
 * 单价是"每百万 token"，所以先除 1e6 再乘。除零在这里不会发生（常数是 1e6），
 * 但**价格**可能被用户配置成 0 或负数，那样也必须退化成 0 而不是负数金额。
 */
export function estimateCost(
  sample: Pick<UsageSample, "model" | "promptTokens" | "completionTokens">,
  table: UsagePriceTable = DEFAULT_PRICE_TABLE,
): number {
  const price = priceFor(sample.model, table);
  const prompt = safeTokens(sample.promptTokens);
  const completion = safeTokens(sample.completionTokens);
  const inputCost = (prompt / 1_000_000) * safePrice(price.input);
  const outputCost = (completion / 1_000_000) * safePrice(price.output);
  return roundUsd(inputCost + outputCost);
}

/**
 * 本地日期键（YYYY-MM-DD）。
 *
 * 用本地时区而不是 UTC：用户问的是"今天我花了多少"，UTC 的今天在晚上八点就换天了，
 * 那时界面上"今天"会突然归零。
 */
export function localDayKey(at: number): string {
  const date = new Date(Number.isFinite(at) ? at : Date.now());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

interface Bucket {
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  label: string;
}

const toTotals = (bucket: { promptTokens: number; completionTokens: number; costUsd: number }): UsageTotals => ({
  promptTokens: bucket.promptTokens,
  completionTokens: bucket.completionTokens,
  totalTokens: bucket.promptTokens + bucket.completionTokens,
  costUsd: roundUsd(bucket.costUsd),
});

/**
 * 分组汇总。
 *
 * 纯函数：不碰库、不读时钟、不知道 Bot 叫什么（labelOf 由调用方给）。
 * 这样"按天/按 Bot 各是多少"能被单测钉死，而不用拖一个真 sqlite 进来。
 *
 * 排序：按天是时间正序（时间线就该这样读）；按 Bot 是 token 降序——
 * 用户打开这一块想问的是"哪个最贵"，排在最上面的应该是它。
 */
export function summarizeUsage(
  samples: readonly UsageSample[],
  options: {
    groupBy: UsageGroupBy;
    priceTable?: UsagePriceTable | undefined;
    /** agent 分组的中文名（宿主有 agents 仓储；纯函数不该知道它） */
    labelOf?: ((agentId: string | null) => string) | undefined;
  },
): { total: UsageTotals; groups: UsageGroup[] } {
  const table = options.priceTable ?? DEFAULT_PRICE_TABLE;
  const total = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
  const buckets = new Map<string, Bucket>();

  for (const sample of samples) {
    const prompt = safeTokens(sample.promptTokens);
    const completion = safeTokens(sample.completionTokens);
    const cost = estimateCost({ model: sample.model, promptTokens: prompt, completionTokens: completion }, table);

    total.promptTokens += prompt;
    total.completionTokens += completion;
    total.costUsd += cost;

    const key = options.groupBy === "day" ? localDayKey(sample.createdAt) : (sample.agentId ?? UNKNOWN_AGENT_KEY);
    const label =
      options.groupBy === "day" ? key : (options.labelOf?.(sample.agentId) ?? sample.agentId ?? UNKNOWN_AGENT_KEY);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, { promptTokens: prompt, completionTokens: completion, costUsd: cost, label });
    } else {
      bucket.promptTokens += prompt;
      bucket.completionTokens += completion;
      bucket.costUsd += cost;
    }
  }

  const groups = [...buckets.entries()]
    .map(([key, bucket]) => ({ key, label: bucket.label, ...toTotals(bucket) }))
    .toSorted((a, b) =>
      options.groupBy === "day" ? a.key.localeCompare(b.key) : b.totalTokens - a.totalTokens,
    );

  return { total: toTotals(total), groups };
}
