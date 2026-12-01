import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ContextSettings {
  compactionEnabled: boolean;
}

const DEFAULT_SETTINGS: ContextSettings = { compactionEnabled: true };

function settingsPath(dataDir: string): string {
  return join(dataDir, "context.json");
}

export function readContextSettings(dataDir: string): ContextSettings {
  const path = settingsPath(dataDir);
  if (!existsSync(path)) return { ...DEFAULT_SETTINGS };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return { ...DEFAULT_SETTINGS };
    const enabled = (parsed as Record<string, unknown>)["compactionEnabled"];
    return { compactionEnabled: typeof enabled === "boolean" ? enabled : DEFAULT_SETTINGS.compactionEnabled };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function writeContextSettings(dataDir: string, settings: ContextSettings): ContextSettings {
  mkdirSync(dataDir, { recursive: true });
  const path = settingsPath(dataDir);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
  return { ...settings };
}
