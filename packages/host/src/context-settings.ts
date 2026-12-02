import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ContextSettings {
  compactionEnabled: boolean;
  artifactRetentionDays: number;
}

const DEFAULT_SETTINGS: ContextSettings = { compactionEnabled: true, artifactRetentionDays: 30 };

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
    const retention = "artifactRetentionDays" in parsed ? parsed.artifactRetentionDays : undefined;
    return {
      compactionEnabled: typeof enabled === "boolean" ? enabled : DEFAULT_SETTINGS.compactionEnabled,
      artifactRetentionDays: typeof retention === "number" && Number.isInteger(retention) && retention >= 1 && retention <= 3650
        ? retention
        : DEFAULT_SETTINGS.artifactRetentionDays,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function writeContextSettings(dataDir: string, settings: ContextSettings): ContextSettings {
  mkdirSync(dataDir, { recursive: true });
  const path = settingsPath(dataDir);
  const temporary = `${path}.tmp`;
  const normalized = {
    compactionEnabled: settings.compactionEnabled,
    artifactRetentionDays: Number.isInteger(settings.artifactRetentionDays) && settings.artifactRetentionDays >= 1 && settings.artifactRetentionDays <= 3650
      ? settings.artifactRetentionDays
      : DEFAULT_SETTINGS.artifactRetentionDays,
  };
  writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
  return normalized;
}
