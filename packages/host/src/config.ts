import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PermissionTier } from "@hibot/tools";

/**
 * 模型接入配置。落 `<dataDir>/config.json`，与密钥分开：
 * 配置里只有 keyId（随机文件名）和 keyTail（显示用），**永远没有明文密钥**。
 *
 * 多个网关各存一条；默认网关的 id 固定为 "default"，老版本的单份配置升级成它。
 */
export interface ProviderConfig {
  id: string;
  name: string;
  baseURL: string;
  model: string;
  /** 密钥在 secrets/ 下的文件名（UUID，不含 provider 名，见《05》§3） */
  keyId: string | null;
  /** 明文密钥后 4 位，仅用于界面回显 */
  keyTail: string | null;
}

export interface ProvidersConfig {
  providers: ProviderConfig[];
  defaultProviderId: string | null;
}

export const DEFAULT_PROVIDER_ID = "default";
export const DEFAULT_PROVIDER_NAME = "默认网关";

/** 老的单份配置。多网关接口之外的调用方（含旧测试）还在用，读写都映射到默认网关。 */
export interface ModelConfig {
  baseURL: string;
  model: string;
  keyId: string | null;
  keyTail: string | null;
}

export const EMPTY_MODEL_CONFIG: ModelConfig = { baseURL: "", model: "", keyId: null, keyTail: null };

export function configPath(dataDir: string): string {
  return join(dataDir, "config.json");
}

const emptyProviders = (): ProvidersConfig => ({ providers: [], defaultProviderId: null });

/** 一条网关只要 id 是字符串就算数；其余字段缺了就退化成空，不让一行坏数据废掉整份配置 */
function toProvider(raw: unknown): ProviderConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const id = p["id"];
  if (typeof id !== "string" || id === "") return null;
  return {
    id,
    name: typeof p["name"] === "string" ? p["name"] : "",
    baseURL: typeof p["baseURL"] === "string" ? p["baseURL"] : "",
    model: typeof p["model"] === "string" ? p["model"] : "",
    keyId: typeof p["keyId"] === "string" ? p["keyId"] : null,
    keyTail: typeof p["keyTail"] === "string" ? p["keyTail"] : null,
  };
}

/**
 * 老文件 `{ model: {...} }` 升级成"一条默认网关"。
 *
 * 只在读的时候换算、不立刻回写：升级后用户还没改配置就崩了的话，
 * 老版本安装包回滚回去仍然读得懂这份文件（只加不删）。
 */
function fromLegacyModel(raw: unknown): ProvidersConfig {
  if (typeof raw !== "object" || raw === null) return emptyProviders();
  const m = raw as Record<string, unknown>;
  return {
    providers: [
      {
        id: DEFAULT_PROVIDER_ID,
        name: DEFAULT_PROVIDER_NAME,
        baseURL: typeof m["baseURL"] === "string" ? m["baseURL"] : "",
        model: typeof m["model"] === "string" ? m["model"] : "",
        keyId: typeof m["keyId"] === "string" ? m["keyId"] : null,
        keyTail: typeof m["keyTail"] === "string" ? m["keyTail"] : null,
      },
    ],
    defaultProviderId: DEFAULT_PROVIDER_ID,
  };
}

/** 读配置。文件不存在、坏 JSON、字段类型不对——一律退化成空配置，不让宿主起不来。 */
export function readProvidersConfig(dataDir: string): ProvidersConfig {
  const path = configPath(dataDir);
  if (!existsSync(path)) return emptyProviders();

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return emptyProviders();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyProviders();

  const root = parsed as Record<string, unknown>;
  const rawProviders = root["providers"];
  if (rawProviders === undefined) return fromLegacyModel(root["model"]);
  if (!Array.isArray(rawProviders)) return emptyProviders();

  const providers: ProviderConfig[] = [];
  for (const item of rawProviders) {
    const provider = toProvider(item);
    // 有一条读不懂就整份作废：只丢掉它，用户会以为那个网关"自己没了"；
    // 报空至少是诚实的"去设置里重配"。
    if (provider === null) return emptyProviders();
    providers.push(provider);
  }

  const rawDefault = root["defaultProviderId"];
  const wanted = typeof rawDefault === "string" ? rawDefault : null;
  // 默认指向一条不存在的记录时等于没有默认：界面不能把用户引到一个查不到的地方
  const defaultProviderId = providers.some((p) => p.id === wanted) ? wanted : null;
  return { providers, defaultProviderId };
}

/**
 * 写配置。先写临时文件再 rename：进程在写到一半被杀时，
 * 旧配置仍然完整可用，不会留下半截 JSON 让下次启动读到空配置。
 */
export function writeProvidersConfig(dataDir: string, config: ProvidersConfig): void {
  const path = configPath(dataDir);
  const tmp = `${path}.tmp`;
  const body = { providers: config.providers, defaultProviderId: config.defaultProviderId };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

/**
 * 老接口：多网关之前"全局只有一份配置"。现在它就是默认网关的一个视图，
 * 调用方不必知道这条线——拆掉它会让还在用它的旧调用方（和测试）全部失效。
 */
export function readModelConfig(dataDir: string): ModelConfig {
  const { providers, defaultProviderId } = readProvidersConfig(dataDir);
  const provider = providers.find((p) => p.id === defaultProviderId);
  if (!provider) return EMPTY_MODEL_CONFIG;
  return {
    baseURL: provider.baseURL,
    model: provider.model,
    keyId: provider.keyId,
    keyTail: provider.keyTail,
  };
}

/** 老接口的写：只覆盖默认网关，别的网关原样留着。 */
export function writeModelConfig(dataDir: string, config: ModelConfig): void {
  const { providers, defaultProviderId } = readProvidersConfig(dataDir);
  const id = defaultProviderId ?? DEFAULT_PROVIDER_ID;
  const index = providers.findIndex((p) => p.id === id);
  const next: ProviderConfig = { id, name: providers[index]?.name ?? DEFAULT_PROVIDER_NAME, ...config };
  writeProvidersConfig(dataDir, {
    providers: index === -1 ? [next, ...providers] : providers.map((p) => (p.id === id ? next : p)),
    defaultProviderId: id,
  });
}

/**
 * 全局权限档位。落 `<dataDir>/permission.json`，与网关配置分开：
 * 网关回答"它能连谁"，这一格回答"它能动我多少东西"——混在一份文件里，
 * 换网关时顺手把权限一起改掉的概率不是零（而这是个只该由用户主动改的值）。
 */
export function permissionPath(dataDir: string): string {
  return join(dataDir, "permission.json");
}

/**
 * 读全局档位。null = 没配过，或者这份文件不可信（坏 JSON / 值不认识）。
 *
 * **永远不抛，也永远不猜**：调用方拿到 null 就退回启动参数（默认工作区）。
 * 于是坏配置的后果只有一个方向——回到更严的那一档，绝不会因为文件里写了半截
 * `"ful"` 就把它当成「完全」。降级方向必须是"更严"，这是这一整件事的安全底线。
 */
export function readGlobalTier(dataDir: string): PermissionTier | null {
  const path = permissionPath(dataDir);
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const value = (parsed as Record<string, unknown>)["global"];
  // 用三个字面量逐个比，不用 "in TIERS" 之类的集合判断：
  // 这样"值是不是可用的档位"这件事在类型层面也被收窄到 PermissionTier
  return value === "readonly" || value === "workspace" || value === "full" ? value : null;
}

/**
 * 写全局档位。先写临时文件再 rename，和网关配置同一套：进程在写到一半被杀时，
 * 旧档位仍然完整可读——半截 JSON 读出来是 null，也就是"退回默认档"，
 * 用户看到的是"我设的档没了"，而不是一次没人授权的放权。
 */
export function writeGlobalTier(dataDir: string, tier: PermissionTier): void {
  mkdirSync(dataDir, { recursive: true });
  const path = permissionPath(dataDir);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ global: tier }, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}
