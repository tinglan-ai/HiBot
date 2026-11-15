import type { ProviderModels } from "@hibot/protocol";

/**
 * 「缓存于 X 分钟前」的相对时间。
 *
 * 清单的 fetchedAt 是宿主拉取那一刻，不是界面打开的那一刻：
 * 直接显示时间戳用户得自己换算，而"是不是旧的"正是点刷新前最想知道的事。
 */
export function formatModelCacheAge(fetchedAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - fetchedAt) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** 清单状态行：缓存命中说"缓存于"，刚拉的说"刚刚获取"。个数一并给，用户知道列表是不是空 */
export function modelCatalogLabel(catalog: ProviderModels, now: number): string {
  const age = formatModelCacheAge(catalog.fetchedAt, now);
  const prefix = catalog.fromCache ? `缓存于 ${age}` : age === "刚刚" ? "刚刚获取" : `获取于 ${age}`;
  return `${prefix} · ${catalog.models.length} 个模型`;
}

/**
 * datalist 的候选值：去掉首尾空白与空串，并保持网关返回顺序。
 * 网关偶尔会返回空 id 或重复项；原样塞进 datalist 会出现点不动的空选项。
 */
export function modelOptions(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of models) {
    const value = raw.trim();
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
