import type { ModelCapabilities, ProviderModels } from "@hibot/protocol";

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

/**
 * 清单状态行：缓存命中说"缓存于"，刚拉的说"刚刚获取"，网关没拉通时明说过时。
 *
 * 三种状态必须分得开：缓存命中的"缓存于"是省了这次请求，用户没有任何可修的东西；
 * 而 stale 是**这次该问却没问成**，清单是旧的、可能已经不对了——把它写成
 * "缓存于 1 小时前"会让用户以为一切正常，而那一小时里他可能刚在网关上换了模型。
 *
 * 个数一并给：用户能看出列表是不是空了（空列表 + 网关失败是两种不同的处境）。
 */
export function modelCatalogLabel(catalog: ProviderModels, now: number): string {
  const age = formatModelCacheAge(catalog.fetchedAt, now);
  const count = `${catalog.models.length} 个模型`;
  if (catalog.stale) return `没拉通网关，这是 ${age}的清单 · ${count}`;
  const prefix = catalog.fromCache ? `缓存于 ${age}` : age === "刚刚" ? "刚刚获取" : `获取于 ${age}`;
  return `${prefix} · ${count}`;
}

/**
 * 让宿主探测这个网关支不支持工具调用。
 *
 * 这一步会真的发一次 chat/completions（约 1 token），所以只有用户点「检测」时才调用，
 * 绝不放进入场逻辑——自动探测等于悄悄花钱。
 *
 * 为什么在这里直接 fetch 而不是加一个 client 方法：client.ts 不归这条支线改，
 * 而这里要的只是"把一个宿主 POST 包成 Promise"。拿不到 window.hibot（组件单测在
 * Node 里跑）就抛错，由调用方显示成一行红字。
 */
export async function probeProviderCapabilities(providerId: string, refresh = false): Promise<ModelCapabilities> {
  const hibot = typeof window === "undefined" ? undefined : window.hibot;
  if (typeof hibot?.origin !== "string" || typeof hibot.token !== "string") {
    throw new Error("拿不到宿主地址，无法检测");
  }
  const suffix = refresh ? "?refresh=1" : "";
  const res = await fetch(`${hibot.origin}/v1/settings/providers/${encodeURIComponent(providerId)}/probe${suffix}`, {
    method: "POST",
    headers: { authorization: `Bearer ${hibot.token}` },
  });
  if (!res.ok) throw new Error(`检测失败（HTTP ${res.status}）`);
  return (await res.json()) as ModelCapabilities;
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
