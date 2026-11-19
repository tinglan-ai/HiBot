import {
  DEFAULT_MODEL_PRICE,
  DEFAULT_PRICE_TABLE,
  type TokenPrice,
  type UsageGroup,
  type UsageGroupBy,
  type UsagePriceTable,
  type UsageProviderGroup,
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

/** 来源未知（没有 provider_id 的历史行）的网关分组名：不编一个网关名出来 */
export const UNKNOWN_PROVIDER_LABEL = "未记录网关";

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
 * 这个模型的单价是价格表里真有的，还是退回默认中位档猜的。
 *
 * 按网关统计要区分这两件事：猜出来的金额写成确定的口径比"不知道"更误导——
 * 用户配的是小众/自建网关时，默认档可能差一个量级。界面上那句「≈ 未知」由它决定。
 */
export function hasKnownPrice(model: string, table: UsagePriceTable = DEFAULT_PRICE_TABLE): boolean {
  return lookupPrice(model, table) !== undefined;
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

/**
 * 一组「网关 × 模型」的计数（仓储给的形状；这里只用这几个字段）。
 *
 * 为什么按"网关 × 模型"而不是按网关一口价：同一个网关被 Bot 覆盖过模型时，
 * 两档单价混在同一批用量里，拿一个代表模型去乘总量就把钱算歪了。
 */
export interface ProviderUsageSample {
  providerId: string | null;
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** 网关回过 usage 的轮数 */
  requests: number;
}

interface ProviderBucket {
  providerId: string | null;
  /** 代表模型：这一组里请求数最多的那个 */
  model: string;
  modelRequests: number;
  promptTokens: number;
  completionTokens: number;
  requests: number;
  costUsd: number;
  /** 组里每一个模型都在价格表里才为 true（有一个未知就整组不给金额） */
  priceKnown: boolean;
}

/**
 * 「按网关」汇总：用户配了两三个网关（贵的那家只给难活），要看出贵的那家花了多少。
 *
 * 纯函数：不碰库、时钟、配置（网关名由 nameOf 给），价格口径复用 estimateCost——
 * 这是唯一真相，这里只负责"按网关再加一遍"，不写第二套定价。
 *
 * 排序：钱多的在前。价不知道的组没法比大小，排在最后——它只有一个「≈ 未知」，
 * 顶到第一行反而像在说它最贵。
 */
export function summarizeByProvider(
  samples: readonly ProviderUsageSample[],
  options: {
    priceTable?: UsagePriceTable | undefined;
    /** providerId → 网关名（宿主有网关配置；纯函数不该知道它） */
    nameOf?: ((providerId: string | null) => string) | undefined;
  } = {},
): UsageProviderGroup[] {
  const table = options.priceTable ?? DEFAULT_PRICE_TABLE;
  const buckets = new Map<string | null, ProviderBucket>();

  for (const sample of samples) {
    const prompt = safeTokens(sample.promptTokens);
    const completion = safeTokens(sample.completionTokens);
    const requests = safeTokens(sample.requests);
    const known = hasKnownPrice(sample.model, table);
    const cost = estimateCost({ model: sample.model, promptTokens: prompt, completionTokens: completion }, table);

    const bucket = buckets.get(sample.providerId);
    if (bucket === undefined) {
      buckets.set(sample.providerId, {
        providerId: sample.providerId,
        model: sample.model,
        modelRequests: requests,
        promptTokens: prompt,
        completionTokens: completion,
        requests,
        // 与合并分支同一套算法：金额始终给数，未知价按默认中档估（见下方 costUsd 的注释）
        costUsd: cost,
        priceKnown: known,
      });
      continue;
    }
    bucket.promptTokens += prompt;
    bucket.completionTokens += completion;
    bucket.requests += requests;
    // 始终累加：未知价按默认中档价估，与页头的 total.costUsd 同一套算法，
    // 否则"各组加起来"永远对不上总数（这正是这次修的那处不一致）
    bucket.costUsd += cost;
    if (!known) bucket.priceKnown = false;
    // 同请求数时保留先来的那条：仓储已按请求数降序给出，不靠运气
    if (requests > bucket.modelRequests) {
      bucket.model = sample.model;
      bucket.modelRequests = requests;
    }
  }

  const rows = [...buckets.values()].map<UsageProviderGroup>((bucket) => ({
    providerId: bucket.providerId,
    providerName: options.nameOf?.(bucket.providerId) ?? bucket.providerId ?? UNKNOWN_PROVIDER_LABEL,
    model: bucket.model,
    promptTokens: bucket.promptTokens,
    completionTokens: bucket.completionTokens,
    totalTokens: bucket.promptTokens + bucket.completionTokens,
    requests: bucket.requests,
    // 价不知道就不给数：0 会被读成"这家免费"。界面写「≈ 未知」，这里只如实标记
    /*
     * 金额**始终给数**，哪怕组里有型号不在价表里（那种按默认中档估，与页头的
     * `total.costUsd` 用的是同一套估算）。
     *
     * 以前这里是"只要有一个未知价型号，整组归 0"。那会造成一个自相矛盾的界面：
     * 页头写「总计 ≈ $5.50」，而按网关那张表各组加起来只有 $2.50 —— 用户会以为
     * 有一笔账没记上。分组是同一个总数的另一种切法，**加起来必须对得上**。
     * 不确定性由 `estimated` 表达（那一行带星号并在下面解释一句），不用归零表达。
     */
    costUsd: roundUsd(bucket.costUsd),
    estimated: bucket.priceKnown,
  }));

  // 纯按金额降序：用户看这张表就是想知道"谁最贵"。金额现在对每组都有意义，
  // 不再需要"未知价沉底"那条特殊规则（沉底本来是给"没有数"的行用的）。
  return rows.toSorted((a, b) => {
    const diff = b.costUsd - a.costUsd;
    return diff !== 0 ? diff : a.providerName.localeCompare(b.providerName);
  });
}
