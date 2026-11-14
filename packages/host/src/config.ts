import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 模型接入配置。落 `<dataDir>/config.json`，与密钥分开：
 * 配置里只有 keyId（随机文件名）和 keyTail（显示用），**永远没有明文密钥**。
 */
export interface ModelConfig {
  baseURL: string;
  model: string;
  /** 密钥在 secrets/ 下的文件名（UUID，不含 provider 名，见《05》§3） */
  keyId: string | null;
  /** 明文密钥后 4 位，仅用于界面回显 */
  keyTail: string | null;
}

export const EMPTY_MODEL_CONFIG: ModelConfig = { baseURL: "", model: "", keyId: null, keyTail: null };

interface ConfigFile {
  model?: Partial<ModelConfig>;
}

export function configPath(dataDir: string): string {
  return join(dataDir, "config.json");
}

/** 读配置。文件不存在、坏 JSON、字段类型不对——一律退化成"未配置"，不让宿主起不来。 */
export function readModelConfig(dataDir: string): ModelConfig {
  const path = configPath(dataDir);
  if (!existsSync(path)) return EMPTY_MODEL_CONFIG;
  let parsed: ConfigFile;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as ConfigFile;
  } catch {
    return EMPTY_MODEL_CONFIG;
  }
  const m = parsed.model;
  if (!m) return EMPTY_MODEL_CONFIG;
  return {
    baseURL: typeof m.baseURL === "string" ? m.baseURL : "",
    model: typeof m.model === "string" ? m.model : "",
    keyId: typeof m.keyId === "string" ? m.keyId : null,
    keyTail: typeof m.keyTail === "string" ? m.keyTail : null,
  };
}

/**
 * 写配置。先写临时文件再 rename：进程在写到一半被杀时，
 * 旧配置仍然完整可用，不会留下半截 JSON 让下次启动读到空配置。
 */
export function writeModelConfig(dataDir: string, config: ModelConfig): void {
  const path = configPath(dataDir);
  const tmp = `${path}.tmp`;
  const body: ConfigFile = { model: config };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}
