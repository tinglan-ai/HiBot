import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageSize } from "@hibot/protocol";

/**
 * 生图配置。落 `<dataDir>/image.json`，和网关配置（config.json）分开存。
 *
 * 为什么单独一份文件：生图走的是**另一个**网关（它没有 chat/completions，对话网关也没有
 * images/generations）。混进 config.json 的话，用户在"设置 → 模型"里改坏一处会连画图一起废掉，
 * 而两件事的地址、模型名、密钥本来就不一样。
 *
 * 密钥仍然只有 keyId + keyTail：明文一步都不出宿主进程，落盘的是 SecretStore 的密文。
 */
export interface ImageConfig {
  baseURL: string;
  model: string;
  /** 尺寸档。默认 "1k"：三档里最便宜的一档 */
  size: ImageSize;
  /** 密钥在 secrets/ 下的文件名（UUID） */
  keyId: string | null;
  /** 明文密钥后 4 位，仅用于界面回显 */
  keyTail: string | null;
}

/** 没配过的样子。size 给 "1k"：读不到配置时也该是最便宜的那一档，而不是"随便挑一个" */
export const EMPTY_IMAGE_CONFIG: ImageConfig = {
  baseURL: "",
  model: "",
  size: "1k",
  keyId: null,
  keyTail: null,
};

export function imageConfigPath(dataDir: string): string {
  return join(dataDir, "image.json");
}

/**
 * 字段缺失 → 用空值；**类型不对 → 整份作废**。
 *
 * 类型不对（mode: 123、size: "8k"）不是"某个字段坏了"，是"这份文件不是我们写的东西"。
 * 硬猜一个值填进去的后果不对称：猜成 4k 会让用户下次画一张图多花几倍的钱。
 */
function asText(value: unknown, fallback: string): string | null {
  if (value === undefined) return fallback;
  return typeof value === "string" ? value : null;
}

/** null 与缺失都算"没有"；其余非字符串一律作废 */
function asOptionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

/**
 * 读配置。**永远不抛**：这是启动路径，一个坏文件不能让宿主起不来。
 * 读不懂就退回空配置，界面上显示"还没配"，用户重填一次即可。
 */
export function readImageConfig(dataDir: string): ImageConfig {
  const path = imageConfigPath(dataDir);
  if (!existsSync(path)) return EMPTY_IMAGE_CONFIG;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return EMPTY_IMAGE_CONFIG;
  }
  if (typeof parsed !== "object" || parsed === null) return EMPTY_IMAGE_CONFIG;
  const root = parsed as Record<string, unknown>;

  const baseURL = asText(root["baseURL"], "");
  const model = asText(root["model"], "");
  const keyId = asOptionalText(root["keyId"]);
  const keyTail = asOptionalText(root["keyTail"]);
  if (baseURL === null || model === null || keyId === undefined || keyTail === undefined) return EMPTY_IMAGE_CONFIG;

  const size = root["size"];
  // 三个字面量逐个比：这样"值是不是可用的档位"在类型层面也收窄到 ImageSize
  if (size !== "1k" && size !== "2k" && size !== "4k") return EMPTY_IMAGE_CONFIG;

  return { baseURL, model, size, keyId, keyTail };
}

/**
 * 写配置。先写临时文件再 rename：进程在写到一半被杀时旧配置仍然完整可读，
 * 不会留下半截 JSON 让下次启动读到"没配"（用户会以为自己的 Key 丢了）。
 */
export function writeImageConfig(dataDir: string, config: ImageConfig): void {
  mkdirSync(dataDir, { recursive: true });
  const path = imageConfigPath(dataDir);
  const tmp = `${path}.tmp`;
  const body = {
    baseURL: config.baseURL,
    model: config.model,
    size: config.size,
    keyId: config.keyId,
    keyTail: config.keyTail,
  };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}
