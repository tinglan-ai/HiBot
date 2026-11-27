import { ToolError } from "../types.js";
import { decodeEntities, stripTags } from "./html.js";

/**
 * 免费搜索线路：不需要任何 API key，靠抓搜索结果页。
 *
 * 为什么是这两个：DuckDuckGo Lite 与 Bing 的结果页都是服务端渲染的纯 HTML
 * （没有前端框架、没有 JS 兜底），正则就能稳定解析；实测中文与英文查询都能用。
 * 反过来，Google 的结果页几乎全是 JS 注入，SearXNG 要靠自建/公共实例（随时会挂），
 * 都不适合塞进一个客户端产品。
 *
 * 代价写在明处：这是**抓页面**，不是官方 API。被限流或被要求验证码时只能退到下一个引擎，
 * 两个都退不了就给用户一句人话。所以这里必须做回退链，不是可选项。
 */

/** 与桌面端 Chrome 一致的 UA。用默认的 node fetch UA 会被直接判成机器人。 */
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

export const DDG_LITE_URL = "https://lite.duckduckgo.com/lite/";
export const BING_URL = "https://www.bing.com/search";

export interface WebSource {
  url: string;
  title?: string;
  snippet?: string;
}

export interface SearchOutcome {
  sources: WebSource[];
  /** 真正给出结果的那个引擎（"ddg-lite" / "bing"） */
  engine: string;
  /** 试过但失败的引擎与原因，反过来让用户知道"为什么这么慢" */
  failures: Array<{ engine: string; reason: string }>;
}

/** 可替换的 fetch。单测注入替身，生产就是全局 fetch。 */
export type WebFetch = (url: string, init?: RequestInit) => Promise<Response>;

let activeFetch: WebFetch = (url, init) => fetch(url, init);

/** 只为测试：把 fetch 换成替身（传 null 恢复）。 */
export function setWebFetch(next: WebFetch | null): void {
  activeFetch = next ?? ((url, init) => fetch(url, init));
}

/**
 * 当前生效的 fetch。fetch_url 也走它——搜索与抓取共用同一个注入点，
 * 否则单测只能测到搜索那一半，抓取那一半会真的连外网。
 */
export function webFetch(url: string, init?: RequestInit): Promise<Response> {
  return activeFetch(url, init);
}

export function webUserAgent(): string {
  return USER_AGENT;
}

/** 抓一个页面，超时与 UA 统一在这里给。 */
async function fetchHtml(url: string, acceptLanguage: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const own = new AbortController();
  const timer = setTimeout(() => own.abort(), timeoutMs);
  const onAbort = (): void => own.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await activeFetch(url, {
      headers: {
        "user-agent": USER_AGENT,
        "accept-language": acceptLanguage,
        accept: "text/html,application/xhtml+xml",
      },
      redirect: "follow",
      signal: own.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    // 用户点了停止：这条要原样往上抛，不能被当成"引擎失败"而触发回退（那会继续发请求）
    if (signal?.aborted === true) throw err;
    if (own.signal.aborted) throw new Error(`${timeoutMs / 1000} 秒没响应`, { cause: err });
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** DuckDuckGo 的跳转壳 /l/?uddg=<真实地址>：把真实地址解出来。 */
function unwrapDdgUrl(href: string): string | null {
  const raw = decodeEntities(href);
  const match = raw.match(/[?&]uddg=([^&]+)/);
  if (match?.[1] !== undefined) {
    try {
      const url = decodeURIComponent(match[1]);
      return /^https?:\/\//i.test(url) ? url : null;
    } catch {
      return null;
    }
  }
  return /^https?:\/\//i.test(raw) ? raw : null;
}

/** Bing 把结果 URL 包成 bing.com/ck/a?u=a1<base64url>：解出真实地址。 */
function unwrapBingUrl(href: string): string {
  const url = decodeEntities(href);
  if (!/^https?:\/\/(www\.)?bing\.com\/ck\/a/i.test(url)) return url;
  try {
    const packed = new URL(url).searchParams.get("u");
    if (packed === null) return url;
    const base64 = packed.startsWith("a1") ? packed.slice(2) : packed;
    const decoded = Buffer.from(base64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return /^https?:\/\//.test(decoded) ? decoded : url;
  } catch {
    return url;
  }
}

/**
 * 解析 DuckDuckGo Lite 结果页。
 *
 * 结构（2026-11 实测）：
 *   <a rel="nofollow" href="//duckduckgo.com/l/?uddg=…" class='result-link'>标题</a>
 *   <td class='result-snippet'> 摘要 </td>
 * 注意 class 用的是**单引号**，正则两种都要吃。链接与摘要分属不同 <tr>，靠出现顺序配对。
 */
export function parseDdgLite(html: string, maxResults: number): WebSource[] {
  const anchors = [...html.matchAll(/<a\b[^>]*class=['"]result-link['"][^>]*>[\s\S]*?<\/a>/g)];
  const snippets = [...html.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g)];
  const sources: WebSource[] = [];
  for (let i = 0; i < anchors.length; i += 1) {
    const tag = anchors[i]?.[0] ?? "";
    const href = tag.match(/href="([^"]*)"/)?.[1];
    if (href === undefined) continue;
    const url = unwrapDdgUrl(href);
    if (url === null) continue;
    const title = stripTags(tag.replace(/^<a\b[^>]*>/i, "").replace(/<\/a>$/i, ""));
    const rawSnippet = snippets[i]?.[1];
    const snippet = rawSnippet === undefined ? "" : stripTags(rawSnippet);
    sources.push({
      url,
      ...(title === "" ? {} : { title }),
      ...(snippet === "" ? {} : { snippet }),
    });
    if (sources.length >= maxResults) break;
  }
  return sources;
}

/**
 * 解析 Bing 结果页。
 *
 * 每条结果是一个 <li class="b_algo">，块内有 <h2><a href>标题</a></h2> 与 <p>摘要</p>。
 * 块开头会塞一堆 <link rel=stylesheet>，但那些是 <link> 不是 <a>，抓第一个 <a href> 就是标题链接。
 */
export function parseBing(html: string, maxResults: number): WebSource[] {
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? [];
  const sources: WebSource[] = [];
  for (const block of blocks) {
    const href = block.match(/<a[^>]*href="(https?:\/\/[^"]+)"/)?.[1];
    if (href === undefined) continue;
    const titleRaw = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/)?.[1];
    const snippetRaw = block.match(/<p[^>]*>([\s\S]*?)<\/p>/)?.[1];
    const title = titleRaw === undefined ? "" : stripTags(titleRaw);
    const snippet = snippetRaw === undefined ? "" : stripTags(snippetRaw);
    sources.push({
      url: unwrapBingUrl(href),
      ...(title === "" ? {} : { title }),
      ...(snippet === "" ? {} : { snippet }),
    });
    if (sources.length >= maxResults) break;
  }
  return sources;
}

/** 同一篇文章常在两个引擎里出现：按去掉协议与尾斜杠的地址去重，先到先得。 */
function dedupe(sources: readonly WebSource[], maxResults: number): WebSource[] {
  const seen = new Set<string>();
  const out: WebSource[] = [];
  for (const source of sources) {
    const key = source.url.replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(source);
    if (out.length >= maxResults) break;
  }
  return out;
}

/** 时间过滤只能靠各引擎自己的参数：DDG 用 df，Bing 的写法需要复杂参数，先不给它。 */
function ddgTimeFilter(days: number | undefined): string | null {
  if (days === undefined) return null;
  if (days <= 2) return "d";
  if (days <= 14) return "w";
  if (days <= 90) return "m";
  return "y";
}

export interface SearchWebOptions {
  maxResults: number;
  /** 只看最近 N 天（不给就是全部时间） */
  days?: number | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}

/**
 * 依次试两个引擎，第一个给出结果的赢。
 *
 * "给出结果"包括空结果：DDG 回 200 但 0 条时**继续试 Bing**，因为中文长尾查询在 DDG 上
 * 经常真的一条都没有，而 Bing 有——这不是失败，是覆盖度不同。两个引擎都 0 条才算没找到。
 */
export async function searchWeb(query: string, options: SearchWebOptions): Promise<SearchOutcome> {
  const timeoutMs = options.timeoutMs ?? 8000;
  const failures: Array<{ engine: string; reason: string }> = [];

  const ddgParams = new URLSearchParams({ q: query, adlt: "-1" });
  const df = ddgTimeFilter(options.days);
  if (df !== null) ddgParams.set("df", df);
  try {
    const html = await fetchHtml(`${DDG_LITE_URL}?${ddgParams}`, "zh-CN,zh;q=0.9,en;q=0.8", timeoutMs, options.signal);
    const sources = dedupe(parseDdgLite(html, options.maxResults), options.maxResults);
    if (sources.length > 0) return { sources, engine: "ddg-lite", failures };
    failures.push({ engine: "ddg-lite", reason: "没有结果" });
  } catch (err) {
    if (options.signal?.aborted === true) throw err;
    failures.push({ engine: "ddg-lite", reason: err instanceof Error ? err.message : String(err) });
  }

  const bingParams = new URLSearchParams({ q: query, adlt: "off" });
  try {
    const html = await fetchHtml(`${BING_URL}?${bingParams}`, "zh-CN,zh;q=0.9,en;q=0.8", timeoutMs, options.signal);
    const sources = dedupe(parseBing(html, options.maxResults), options.maxResults);
    if (sources.length > 0) return { sources, engine: "bing", failures };
    failures.push({ engine: "bing", reason: "没有结果" });
  } catch (err) {
    if (options.signal?.aborted === true) throw err;
    failures.push({ engine: "bing", reason: err instanceof Error ? err.message : String(err) });
  }

  // 两个引擎都连不上和"连上了但真没这个内容"是两件事，给模型的反应应该不一样
  const allFailed = failures.every((f) => f.reason !== "没有结果");
  if (allFailed) {
    const detail = failures.map((f) => `${f.engine}：${f.reason}`).join("；");
    throw new ToolError("NETWORK", `两个免费搜索线路都没连上（${detail}）。可以改用 fetch_url 直接抓某个已知网址。`);
  }
  return { sources: [], engine: "none", failures };
}
