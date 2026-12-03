/**
 * 自动更新的纯函数部分：版本比较、清单解析、三态判定。
 *
 * 这里不碰网络也不读文件，所以每一条都能直接单测；真正发请求的在 routes/update.ts。
 */
import type { UpdateChannel, UpdateCheckResult, UpdateManifest } from "@hibot/protocol";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** 预发布标识（"beta.1" → ["beta", "1"]）。空数组 = 正式版 */
  prerelease: string[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_RE = /^\d+$/;

/**
 * 解析版本号。
 *
 * 只认三段："1.4" 不算合法——放它进来就会得到 major=1 minor=4 patch=0 这种
 * 谁也没写过的版本号，而版本比较是"该不该更新"的唯一判据，这里不许猜。
 */
export function parseSemver(input: string): ParsedVersion | null {
  const match = SEMVER_RE.exec(input.trim());
  if (match === null) return null;
  const pre = match[4];
  return {
    major: Number(match[1] ?? "0"),
    minor: Number(match[2] ?? "0"),
    patch: Number(match[3] ?? "0"),
    prerelease: pre === undefined ? [] : pre.split("."),
  };
}

/**
 * 预发布标识逐段比较（SemVer 2.0 §11）。
 *
 * 三条规则按顺序起作用，任一条写错都会把 beta 判成比正式版新：
 * 1. 没有预发布标识的版本优先级更高（1.4.0 > 1.4.0-beta.1）；
 * 2. 纯数字段按数值比（beta.10 > beta.9，不是字典序）；
 * 3. 数字段低于含字母的段；段都相同时先到头的更小（beta < beta.1）。
 */
function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = NUMERIC_RE.test(x);
    const yNumeric = NUMERIC_RE.test(y);
    if (xNumeric && yNumeric) {
      const delta = Number(x) - Number(y);
      if (delta !== 0) return delta < 0 ? -1 : 1;
      continue;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 版本优先级比较：a 更新返回 1，相同 0，a 更旧 -1；任一侧不合法返回 null */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === null || pb === null) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const pre = comparePrerelease(pa.prerelease, pb.prerelease);
  return pre === 0 ? 0 : pre > 0 ? 1 : -1;
}

/** 清单解析结果。失败时给的是能直接显示给用户的一句话 */
export type ManifestParse =
  | { ok: true; manifest: UpdateManifest }
  | { ok: false; detail: string };

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * 读 electron-builder 生成的 latest.yml。
 *
 * 刻意不引 yaml 依赖：这里只读五个字段，多一个通用解析器就多一条被畸形输入打穿的路径，
 * 而且 pnpm 严格模式下它还得单独进 host 的依赖。所以只认顶格的 key: value——
 * files 是缩进列表，里面的 url / sha512 因此被天然跳过（顶层本来就有 path 与 sha512）。
 *
 * 支持的形态：单行值、单/双引号包裹、| 与 > 块标量（releaseNotes 常用）。
 * 不支持：锚点、别名、多文档、嵌套取值的花括号写法——这些 electron-builder 不会产出。
 */
export function parseLatestYml(text: string): ManifestParse {
  const lines = text.split(/\r?\n/);
  const top = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = /^([A-Za-z0-9_.-]+):[ \t]*(.*)$/.exec(line);
    if (match === null) continue;
    const key = match[1] ?? "";
    const value = (match[2] ?? "").trim();
    if (value === "|" || value === ">") {
      const block: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const next = lines[j] ?? "";
        if (next.trim() === "") {
          block.push("");
          continue;
        }
        if (!/^[ \t]/.test(next)) break;
        block.push(next.replace(/^[ \t]+/, ""));
      }
      top.set(key, block.join("\n").trim());
      i = j - 1;
      continue;
    }
    top.set(key, unquote(value));
  }

  const version = top.get("version") ?? "";
  if (parseSemver(version) === null) {
    return { ok: false, detail: `清单里的 version 读不懂：${version === "" ? "(空)" : version}` };
  }
  const file = top.get("path") ?? "";
  if (file === "" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:zip|exe)$/i.test(file)) {
    return { ok: false, detail: "清单里的 path 不是合法的 portable ZIP 文件名" };
  }
  const sha512 = top.get("sha512") ?? "";
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sha512)) {
    return { ok: false, detail: "清单里的 sha512 不是 base64 的 SHA-512 摘要" };
  }
  const sizeRaw = top.get("size") ?? "";
  if (file.toLowerCase().endsWith(".zip") && (!/^\d+$/.test(sizeRaw) || Number(sizeRaw) <= 0 || !Number.isSafeInteger(Number(sizeRaw)))) {
    return { ok: false, detail: "清单里的 size 不是正整数" };
  }
  const releasedAt = (top.get("releaseDate") ?? "").trim();
  return {
    ok: true,
    manifest: {
      version,
      file,
      sha512,
      ...(sizeRaw === "" ? {} : { size: Number(sizeRaw) }),
      notes: top.get("releaseNotes") ?? "",
      releasedAt: releasedAt === "" ? null : releasedAt,
    },
  };
}

/**
 * 源地址 + 通道目录 + 文件名 → 完整 URL。
 *
 * 通道做成目录（/stable/latest.yml、/beta/latest.yml）：内网源就是一个 nginx 目录，
 * 换个通道不用改配置也不用重新发版（《30-工程/04》§5.1）。
 */
export function resolveChannelUrl(feedUrl: string, channel: UpdateChannel, file: string): string {
  if (feedUrl.includes("github.com/") && feedUrl.includes("/releases/latest/download")) {
    return new URL(file, feedUrl.endsWith("/") ? feedUrl : `${feedUrl}/`).href;
  }
  const base = feedUrl.endsWith("/") ? feedUrl : `${feedUrl}/`;
  return new URL(`${channel}/${file}`, base).href;
}

/**
 * 清单 + 当前版本 → 三态。
 *
 * 比版本失败（任一侧读不懂）判"不可用"而不是"已是最新"：把读不懂画成最新，
 * 用户会以为自己在最新版上，而实际上检查根本没做成。
 */
export function decideUpdateCheck(input: {
  current: string;
  channel: UpdateChannel;
  feedUrl: string;
  manifest: UpdateManifest;
}): UpdateCheckResult {
  const cmp = compareSemver(input.manifest.version, input.current);
  if (cmp === null) {
    return {
      state: "unavailable",
      current: input.current,
      reason: `版本号读不懂（源上 ${input.manifest.version} / 本机 ${input.current}）`,
    };
  }
  if (cmp <= 0) return { state: "up-to-date", current: input.current, channel: input.channel };
  let downloadUrl: string;
  try {
    downloadUrl = resolveChannelUrl(input.feedUrl, input.channel, input.manifest.file);
  } catch {
    return { state: "unavailable", current: input.current, reason: "更新源地址拼不出下载地址" };
  }
  return {
    state: "available",
    current: input.current,
    channel: input.channel,
    version: input.manifest.version,
    downloadUrl,
    sha512: input.manifest.sha512,
    ...(input.manifest.size === undefined ? {} : { size: input.manifest.size }),
    notes: input.manifest.notes,
    releasedAt: input.manifest.releasedAt,
  };
}
