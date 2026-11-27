import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { UpdateReady } from "@hibot/protocol";

/**
 * 更新的最后一公里：从"下载好的文件"到"安装器真的装它"。
 *
 * 链路有意分成两步落盘：
 *   downloads/<文件名>  →  update-ready.json  →  update-pending.json
 *
 * 前两步由宿主写（它知道下载了什么、摘要对不对），最后一步由**主进程**写
 * （它知道自己在哪个目录、pid 是多少）。安装器只读 update-pending.json——
 * 它没法判断"这个包该不该装"，只看有没有人正经地发起过这次更新。
 */

export const UPDATE_READY_FILE = "update-ready.json";
export const UPDATE_PENDING_FILE = "update-pending.json";

/**
 * 待装标记的有效期。
 *
 * 不设过期的话，用户哪天双击了一次安装包，安装器会读到一周前留下的标记，
 * 然后"静默地"把老版本装回去。30 分钟足够走完"下载→点安装→重启"，
 * 又短到不会在下次双击时被误认。
 */
export const PENDING_TTL_MS = 30 * 60 * 1000;

export interface PendingUpdate {
  version: string;
  /** 装到哪。更新必须原地覆盖：装到别处等于给用户留两个 HiBot */
  installDir: string;
  /** 发起更新的进程。安装器要等它退出才能覆盖 exe（Windows 不许改正在跑的程序） */
  pid: number;
  requestedAt: string;
}

function filePath(dataDir: string, name: string): string {
  return join(dataDir, name);
}

export function readyPath(dataDir: string): string {
  return filePath(dataDir, UPDATE_READY_FILE);
}

export function pendingPath(dataDir: string): string {
  return filePath(dataDir, UPDATE_PENDING_FILE);
}

/** 落一条待装记录。写失败不抛：装不了更新不该让一次成功的下载看起来也失败了 */
export async function writeReady(dataDir: string, ready: UpdateReady): Promise<void> {
  try {
    await writeFile(readyPath(dataDir), JSON.stringify(ready, null, 2), "utf8");
  } catch {
    // 忽略：下一次 apply 会报"还没有下载好的更新包"，用户重下即可
  }
}

/** 读待装记录。坏 JSON / 缺字段一律当没有——半个记录比没有更危险 */
export async function readReady(dataDir: string): Promise<UpdateReady | null> {
  let raw: string;
  try {
    raw = await readFile(readyPath(dataDir), "utf8");
  } catch {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Partial<UpdateReady>;
    if (
      typeof record.version !== "string" ||
      typeof record.path !== "string" ||
      typeof record.sha512 !== "string" ||
      typeof record.downloadedAt !== "string"
    ) {
      return null;
    }
    return {
      version: record.version,
      path: record.path,
      sha512: record.sha512,
      downloadedAt: record.downloadedAt,
    };
  } catch {
    return null;
  }
}

export async function clearReady(dataDir: string): Promise<void> {
  await rm(readyPath(dataDir), { force: true }).catch(() => undefined);
}

export async function writePending(dataDir: string, pending: PendingUpdate): Promise<void> {
  await writeFile(pendingPath(dataDir), JSON.stringify(pending, null, 2), "utf8");
}

/**
 * 读待装标记。安装器启动时调它决定走静默更新还是照常弹安装界面。
 *
 * 过期或字段不全的标记会被删掉并返回 null：一个装不成也删不掉的标记，
 * 会让用户之后每次双击安装包都得到一个"静默什么都不发生"的安装器。
 */
export async function readPending(dataDir: string, now: Date = new Date()): Promise<PendingUpdate | null> {
  let raw: string;
  try {
    raw = await readFile(pendingPath(dataDir), "utf8");
  } catch {
    return null;
  }
  let parsed: PendingUpdate | null = null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null) {
      const record = value as Partial<PendingUpdate>;
      if (
        typeof record.version === "string" &&
        typeof record.installDir === "string" &&
        typeof record.pid === "number" &&
        typeof record.requestedAt === "string"
      ) {
        parsed = {
          version: record.version,
          installDir: record.installDir,
          pid: record.pid,
          requestedAt: record.requestedAt,
        };
      }
    }
  } catch {
    parsed = null;
  }
  if (parsed === null) {
    await clearPending(dataDir);
    return null;
  }
  const requested = Date.parse(parsed.requestedAt);
  if (!Number.isFinite(requested) || now.getTime() - requested > PENDING_TTL_MS) {
    await clearPending(dataDir);
    return null;
  }
  return parsed;
}

export async function clearPending(dataDir: string): Promise<void> {
  await rm(pendingPath(dataDir), { force: true }).catch(() => undefined);
}

/** 算文件的 sha512（base64）。安装前重算一次：下载完到点安装之间文件可能被换掉 */
export function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha512");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("base64")));
  });
}
