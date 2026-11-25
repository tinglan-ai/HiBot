import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * 内容寻址的图片 blob（生图结果）。
 *
 * 和头像（avatars.ts）是同一个思路，只是这里**不裁剪、不校验像素**：图是网关吐回来的，
 * 宿主原样存、原样给界面看。id 是 sha256(内容)：
 * - 同一张图永远不会落两份（用户让 Bot 画两次同样的东西，磁盘上只有一份）；
 * - id 猜不出来（256 位），于是免鉴权地挂在 <img src> 上也是安全的。
 *
 * 文件固定叫 `<id>.png`。为什么固定扩展名而不是按内容嗅探：网关这一路只回 PNG
 * （带 C2PA 元数据），而 content-type 由路由写死 image/png——猜错一次就是浏览器不显示。
 */
export interface BlobStore {
  put(bytes: Buffer): { id: string };
  /** 只接受 64 位小写 hex 的 id，其余一律 null（**路径穿越的唯一防线**就是这一行判断） */
  get(id: string): Uint8Array | null;
  /** 磁盘占用：只统计 `<64hex>.png`，目录里的 .tmp 残片不算进去 */
  stats(): { count: number; bytes: number };
  /**
   * 删掉**没有被任何消息引用**、且落盘超过 `minAgeMs` 的图。
   *
   * 为什么要"多久之前"：一张图先落 blob、后才由 turn 写成 attachment 片段，
   * 中间那几十毫秒里它看起来就是"没人引用"。按年龄过滤把这段竞态挡在门外。
   *
   * 返回删了几张、释放多少字节；**任何一张删失败都只跳过**（杀毒软件占着句柄是常态），
   * 不让一次清理把整个动作报成失败。
   */
  prune(
    referenced: ReadonlySet<string>,
    options?: { minAgeMs?: number; now?: number },
  ): { deleted: number; freedBytes: number };
  /**
   * 磁盘上这张图有多大（字节）；没有就是 null。
   *
   * 导出要用它先按大小挑图，再决定读哪几张：一个用了半年的库里可能有几百张图，
   * "先全读进内存再挑"是几百 MB 的峰值，而包里其实只装得下 40MB。
   */
  size(id: string): number | null;
  /**
   * 导入用：**只有内容真的哈希成这个 id 才写**。
   *
   * 这是内容寻址的全部前提。不校验就等于允许任何一个导出包往图片目录里塞任意文件
   * （而那个目录里的文件会被免鉴权的 GET /v1/blobs/<id> 原样吐给浏览器）。
   * 写盘同样是临时文件 + rename；本地已有同一张就什么都不做。
   */
  putVerified(id: string, bytes: Uint8Array): "written" | "exists" | "mismatch";
}

const ID_PATTERN = /^[a-f0-9]{64}$/u;
const EXT = ".png";

/**
 * 原子写：先写临时文件再 rename。
 *
 * 中途崩溃不会留下一个"看起来存在、其实写了一半"的图，而半截 PNG 一旦被浏览器
 * 缓存一年（immutable），就再也纠正不回来了。
 */
function writeAtomic(dir: string, path: string, bytes: Uint8Array): void {
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不该盖住真正的磁盘错误 */
    }
    throw error;
  }
}

export function createBlobStore(dir: string): BlobStore {
  return {
    put(bytes) {
      const id = createHash("sha256").update(bytes).digest("hex");
      const path = join(dir, `${id}${EXT}`);
      // 已经存过同一张图就什么都不做：重复写入会把一个正在被读的文件短暂截断
      if (existsSync(path)) return { id };
      writeAtomic(dir, path, bytes);
      return { id };
    },

    get(id) {
      // 先卡格式再拼路径：id 来自 URL，不校验就能拼出 ../../ 或任意文件名
      if (!ID_PATTERN.test(id)) return null;
      try {
        return readFileSync(join(dir, `${id}${EXT}`));
      } catch {
        return null;
      }
    },

    stats() {
      let count = 0;
      let bytes = 0;
      for (const name of listBlobFiles(dir)) {
        try {
          const size = statSync(join(dir, name)).size;
          count += 1;
          bytes += size;
        } catch {
          // 刚好被别的进程删了：不计入，也不算失败
        }
      }
      return { count, bytes };
    },

    prune(referenced, options = {}) {
      const minAgeMs = options.minAgeMs ?? 60 * 60 * 1000;
      const now = options.now ?? Date.now();
      let deleted = 0;
      let freedBytes = 0;
      for (const name of listBlobFiles(dir)) {
        const id = name.slice(0, -EXT.length);
        if (referenced.has(id)) continue;
        const path = join(dir, name);
        try {
          const info = statSync(path);
          // 刚落的图还没来得及被写进消息：再等等
          if (now - info.mtimeMs < minAgeMs) continue;
          rmSync(path, { force: true });
          deleted += 1;
          freedBytes += info.size;
        } catch {
          // 删不掉就跳过（被占用 / 已经被删）：统计里如实少算一张
        }
      }
      return { deleted, freedBytes };
    },

    size(id) {
      if (!ID_PATTERN.test(id)) return null;
      try {
        return statSync(join(dir, `${id}${EXT}`)).size;
      } catch {
        return null;
      }
    },

    putVerified(id, bytes) {
      if (!ID_PATTERN.test(id)) return "mismatch";
      if (createHash("sha256").update(bytes).digest("hex") !== id) return "mismatch";
      const path = join(dir, `${id}${EXT}`);
      if (existsSync(path)) return "exists";
      writeAtomic(dir, path, bytes);
      return "written";
    },
  };
}

/** 目录里所有形如 `<64hex>.png` 的文件名；目录不存在返回空（第一次生图之前就是这样） */
function listBlobFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => {
      if (!name.endsWith(EXT)) return false;
      return ID_PATTERN.test(name.slice(0, -EXT.length));
    });
  } catch {
    return [];
  }
}
