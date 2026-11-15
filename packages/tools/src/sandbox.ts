import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { ToolError } from "./types.js";

const isWin = process.platform === "win32";
const normCase = (p: string): string => (isWin ? p.toLowerCase() : p);

/**
 * 解析符号链接后的真实路径。
 *
 * 关键点：目标文件可能还不存在（写新文件），所以要**逐段向上**找最近的已存在祖先，
 * realpath 它，再把剩余段拼回去。直接用 realpathSync 会在写入场景下 ENOENT。
 * 这一步是防"符号链接逃逸"的唯一有效手段（《10-架构/04》§6）：
 * 工作区里有个指向 C:\Windows 的链接时，纯字符串前缀比对会被绕过。
 */
export function canonicalize(target: string): string {
  let current = resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return rest.length > 0 ? join(real, ...rest.toReversed()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      rest.push(basename(current));
      current = parent;
    }
  }
}

/**
 * 目标是否在根之内（含根自身）。
 *
 * 必须带分隔符比对，否则 `D:\work` 会"包含" `D:\workspace-secret`。
 * Windows 大小写不敏感，两边先 normcase。
 */
export function isInside(root: string, target: string): boolean {
  const r = normCase(canonicalize(root));
  const t = normCase(canonicalize(target));
  if (t === r) return true;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** 解析相对路径为绝对路径（以工作区根为基准）。 */
export function resolveInWorkspace(workspaceRoot: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(workspaceRoot, path);
}

/** .git / .ssh 这类目录：任何档位都拒绝，不可审批。 */
const DENY_DIR_SEGMENTS = [".git", ".ssh", ".gnupg"];

export function hitsDenyDir(target: string): boolean {
  const parts = normCase(canonicalize(target)).split(/[\\/]+/);
  return parts.some((s) => DENY_DIR_SEGMENTS.includes(s));
}

/** 密钥类文件名：可以读，但每次都要问，且不提供"记住"。 */
const SECRET_FILE_NAMES = new Set([
  ".env",
  ".npmrc",
  ".git-credentials",
  ".netrc",
  "_netrc",
  ".pypirc",
  "credentials",
  "credentials.json",
  "auth.json",
]);

/** 带私钥/证书的文件后缀。 */
const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];

/**
 * 放在固定目录里的凭据文件（云厂商、容器、K8s）。
 *
 * 单独按路径后缀判，因为只看 basename 的话 `credentials` / `config.json` 太常见，
 * 会把普通文件也拦下来。路径统一转成正斜杠再比，Windows 反斜杠也命中。
 */
const SECRET_PATH_SUFFIXES = [
  "/.aws/credentials",
  "/.docker/config.json",
  "/.kube/config",
  "/.config/gcloud/application_default_credentials.json",
];

/** 密钥类文件：可以读，但每次都要问，且不提供"记住"。 */
export function looksLikeSecret(target: string): boolean {
  const normalized = normCase(target).replaceAll("\\", "/");
  const name = basename(normalized);
  return (
    name === ".env" ||
    name.startsWith(".env.") ||
    SECRET_FILE_NAMES.has(name) ||
    SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(name) ||
    SECRET_PATH_SUFFIXES.some((suffix) => normalized === suffix.slice(1) || normalized.endsWith(suffix)) ||
    /(^|[\\/])secrets?([\\/]|$)/i.test(normalized)
  );
}

/** Windows 系统目录：写入一律 deny，没有正当理由让 AI 改这里。 */
const SYSTEM_PREFIXES = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata\\microsoft",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/system",
  "/library",
];

export function isSystemDir(target: string): boolean {
  // 统一成正斜杠再比：canonicalize 在 Windows 上返回反斜杠，前缀表里两种写法混着用会漏判
  const p = normCase(canonicalize(target)).replaceAll("\\", "/");
  return SYSTEM_PREFIXES.some((raw) => {
    const s = raw.replaceAll("\\", "/");
    return p === s || p.startsWith(s + "/");
  });
}

/**
 * 统一的路径准入检查。抛 ToolError 表示硬拒绝（不弹审批）。
 *
 * outsideApproved 只由宿主在 full 档且用户已批准本次越界时传 true；
 * 其它情况一律按工作区边界拒绝（工具不能靠调用方漏判来兜底）。
 */
export function assertReadable(workspaceRoot: string, rawPath: string, outsideApproved = false): string {
  const p = resolveInWorkspace(workspaceRoot, rawPath);
  if (hitsDenyDir(p)) {
    throw new ToolError("PATH_DENIED", `这个目录不允许读取：${p}`);
  }
  if (!outsideApproved && !isInside(workspaceRoot, p)) {
    throw new ToolError("PATH_OUTSIDE", `这个路径在工作区外：${p}`);
  }
  return p;
}

/**
 * 写类工具的准入检查。
 *
 * 读错位置最多是信息泄漏，写错位置是数据损坏，所以默认必须查越界；
 * 只有宿主在 full 档且用户批准过本次越界时才传 outsideApproved=true。
 * 然后判禁读目录（.git 里写一个文件能让仓库处于奇怪状态）。
 */
export function assertWritable(workspaceRoot: string, rawPath: string, outsideApproved = false): string {
  const p = resolveInWorkspace(workspaceRoot, rawPath);
  if (!outsideApproved && !isInside(workspaceRoot, p)) {
    throw new ToolError("PATH_OUTSIDE", `这个路径在工作区外：${p}`);
  }
  if (hitsDenyDir(p)) {
    throw new ToolError("PATH_DENIED", `这个目录不允许写入：${p}`);
  }
  return p;
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
