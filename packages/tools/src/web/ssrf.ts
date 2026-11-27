import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ToolError } from "../types.js";

/**
 * 抓任意网址的安全边界（SSRF）。
 *
 * 没有这一层时，模型（或网页里的注入文案）可以让它去抓 http://127.0.0.1:8080 的宿主接口、
 * 或者 169.254.169.254 这种云元数据地址，把本机/内网的内容当成"网上查到的资料"读进上下文。
 * 这里只放行**公网**地址：回环、私网、链路本地、组播、保留段一律拒。
 *
 * 判定放在连接之前（先解析域名拿 IP），而不是连接之后再检查——连接已经发出去了，
 * 说什么都晚。重定向每一跳都要重新判定，否则一个公网 URL 302 到 127.0.0.1 就绕过去了。
 */

function ipv4Parts(address: string): number[] | null {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4) return null;
  return parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

/** 公网 IPv4：拒掉所有"本机/内网/链路本地/保留/组播"的段（IANA 特殊用途地址表）。 */
function isPublicIPv4(address: string): boolean {
  const parts = ipv4Parts(address);
  if (parts === null) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false; // 链路本地 + 云元数据 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0.0/24、TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false; // 基准测试段
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // 组播 + 保留
  return true;
}

function isPublicIPv6(address: string): boolean {
  const value = address.toLowerCase();
  if (value === "::" || value === "::1") return false;
  // IPv4 映射地址按 IPv4 判：::ffff:127.0.0.1 就是回环
  if (value.startsWith("::ffff:")) return isPublicIPv4(value.slice(7));
  if (value.startsWith("fc") || value.startsWith("fd")) return false; // ULA
  if (/^fe[89ab]/.test(value)) return false; // 链路本地
  if (value.startsWith("ff")) return false; // 组播
  if (value.startsWith("2001:db8")) return false; // 文档用
  return true;
}

/** 这个 IP 字面量能不能连。非 IP 一律 false（调用方只该把解析出来的地址喂进来）。 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIPv4(address);
  if (family === 6) return isPublicIPv6(address);
  return false;
}

/** 只允许 http / https：file:、data:、ftp: 之类统统不认。 */
export function parseHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ToolError("BAD_ARGS", `这个地址看不懂：${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolError("BLOCKED", `只支持 http / https 地址，这个是 ${url.protocol}`);
  }
  return url;
}

/**
 * 校验一个 URL 指向公网，返回它解析到的地址列表（重定向之后要再调一次）。
 *
 * 域名解析可能给出多个地址（CDN），**任意一个是内网就整条拒**：只要有一条能连到内网，
 * 攻击者就能靠那一跳够到不该够的地方。
 */
export async function assertPublicUrl(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (host === "") throw new ToolError("BLOCKED", "地址里没有主机名");
  // 字面量 IP 直接判，不走 DNS
  if (isIP(host) !== 0) {
    if (!isPublicAddress(host)) throw new ToolError("BLOCKED", `这个地址指向内网或本机，不能抓：${host}`);
    return;
  }
  // localhost 这类名字不走 DNS 也要拦住（有的系统会把它们解析成 127.0.0.1，有的直接失败）
  if (host.toLowerCase() === "localhost" || host.endsWith(".localhost")) {
    throw new ToolError("BLOCKED", "本机地址不能抓");
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new ToolError("NETWORK", `域名解析不了：${host}`);
  }
  if (addresses.length === 0) throw new ToolError("NETWORK", `域名解析不了：${host}`);
  for (const { address } of addresses) {
    if (!isPublicAddress(address)) {
      throw new ToolError("BLOCKED", `${host} 解析到内网地址 ${address}，不能抓`);
    }
  }
}
