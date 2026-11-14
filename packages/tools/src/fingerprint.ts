import { createHash } from "node:crypto";
import { resolve } from "node:path";

/**
 * 参数指纹（《10-架构/04》§4.2）。
 *
 * 为什么不用参数原文：用户批准 `rm -rf build/` 之后，模型传 `rm  -rf  build/`（多空格）
 * 不该重新问一次；但传 `rm -rf src/` 必须重新问。规范化 + 哈希正好解决。
 */
export function fingerprint(toolName: string, args: unknown): string {
  return createHash("sha256").update(`${toolName}\n${canonicalJson(normalize(args))}`).digest("hex");
}

/** 键排序、路径归一化（Windows 大小写不敏感）、去掉不影响语义的空白。 */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value === null || typeof value !== "object") return value;

  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).toSorted()) {
    const v = obj[key];
    if (v === undefined) continue;
    if (key === "path" && typeof v === "string") {
      const abs = resolve(v);
      out[key] = process.platform === "win32" ? abs.toLowerCase() : abs;
    } else if (key === "command" && typeof v === "string") {
      // 折叠连续空白：`rm  -rf   build` 与 `rm -rf build` 视为同一条命令
      out[key] = v.trim().replace(/\s+/g, " ");
    } else {
      out[key] = normalize(v);
    }
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}
