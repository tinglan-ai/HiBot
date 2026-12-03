import { readFile } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

export interface PortableZipCheck {
  ok: true;
  entries: string[];
}

export interface PortableZipError {
  ok: false;
  reason: string;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

function u16(data: Buffer, offset: number): number {
  return data.readUInt16LE(offset);
}

function u32(data: Buffer, offset: number): number {
  return data.readUInt32LE(offset);
}

function asarPackageVersion(data: Buffer): string | null {
  if (data.length < 16) return null;
  const pickleLength = u32(data, 0);
  const headerLength = u32(data, 4);
  if (pickleLength < 8 || headerLength <= 0 || 8 + headerLength > data.length) return null;
  try {
    const header: unknown = JSON.parse(data.subarray(8, 8 + headerLength).toString("utf8"));
    if (typeof header !== "object" || header === null || !("files" in header)) return null;
    const files = header.files;
    if (typeof files !== "object" || files === null || !("package.json" in files)) return null;
    const entry = files["package.json"];
    if (typeof entry !== "object" || entry === null || !("offset" in entry) || !("size" in entry)) return null;
    const offset = Number(entry.offset);
    const size = Number(entry.size);
    const contentsStart = 8 + headerLength;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 1 || contentsStart + offset + size > data.length) return null;
    const packageJson: unknown = JSON.parse(data.subarray(contentsStart + offset, contentsStart + offset + size).toString("utf8"));
    if (typeof packageJson !== "object" || packageJson === null || !("version" in packageJson) || typeof packageJson.version !== "string") return null;
    return packageJson.version;
  } catch {
    return null;
  }
}

export async function validatePortableZip(path: string, expectedVersion: string): Promise<PortableZipCheck | PortableZipError> {
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch {
    return { ok: false, reason: "更新包无法读取" };
  }
  const start = Math.max(0, data.length - 65_557);
  let eocd = -1;
  for (let i = data.length - 22; i >= start; i -= 1) {
    if (i >= 0 && data.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { ok: false, reason: "更新包不是有效 ZIP" };
  const count = u16(data, eocd + 10);
  const centralSize = u32(data, eocd + 12);
  const centralOffset = u32(data, eocd + 16);
  if (centralOffset + centralSize > eocd) return { ok: false, reason: "ZIP 中央目录越界或使用了不支持的 ZIP64 格式" };

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > data.length || u32(data, cursor) !== 0x02014b50) return { ok: false, reason: "ZIP 中央目录损坏" };
    const flags = u16(data, cursor + 8);
    const nameLength = u16(data, cursor + 28);
    const extraLength = u16(data, cursor + 30);
    const commentLength = u16(data, cursor + 32);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > data.length) return { ok: false, reason: "ZIP 条目越界" };
    const name = data.subarray(nameStart, nameEnd).toString(flags & 0x800 ? "utf8" : "binary").replaceAll("\\", "/");
    const directory = name.endsWith("/");
    const normalized = directory ? name.slice(0, -1) : name;
    if (normalized === "" || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || normalized.split("/").some((part) => part === ".." || part === "")) {
      return { ok: false, reason: `ZIP 条目路径不安全：${name}` };
    }
    if (seen.has(normalized)) return { ok: false, reason: `ZIP 存在重复或冲突条目：${normalized}` };
    seen.add(normalized);
    entries.push({
      name: normalized,
      method: u16(data, cursor + 10),
      compressedSize: u32(data, cursor + 20),
      localOffset: u32(data, cursor + 42),
    });
    cursor = nameEnd + extraLength + commentLength;
  }

  const exe = entries.find((entry) => entry.name === "HiBot.exe");
  const asar = entries.find((entry) => entry.name === "resources/app.asar");
  if (exe === undefined || asar === undefined) return { ok: false, reason: "ZIP 缺少 HiBot.exe 或 resources/app.asar" };
  if (![0, 8].includes(asar.method) || u32(data, asar.localOffset) !== 0x04034b50) return { ok: false, reason: "app.asar ZIP 条目格式无法安全读取" };
  const localNameLength = u16(data, asar.localOffset + 26);
  const localExtraLength = u16(data, asar.localOffset + 28);
  const asarStart = asar.localOffset + 30 + localNameLength + localExtraLength;
  const asarEnd = asarStart + asar.compressedSize;
  if (asarEnd > centralOffset) return { ok: false, reason: "app.asar ZIP 条目越界" };
  let archive = data.subarray(asarStart, asarEnd);
  if (asar.method === 8) {
    try {
      archive = inflateRawSync(archive);
    } catch {
      return { ok: false, reason: "app.asar 无法解压校验" };
    }
  }
  const actualVersion = asarPackageVersion(archive);
  if (actualVersion === null || actualVersion !== expectedVersion) return { ok: false, reason: `更新包版本与清单不一致（清单 ${expectedVersion}）` };
  return { ok: true, entries: entries.map((entry) => entry.name) };
}
