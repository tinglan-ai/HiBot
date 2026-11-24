import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
}

const ID_PATTERN = /^[a-f0-9]{64}$/;
const EXT = ".png";

export function createBlobStore(dir: string): BlobStore {
  return {
    put(bytes) {
      const id = createHash("sha256").update(bytes).digest("hex");
      const path = join(dir, `${id}${EXT}`);
      // 已经存过同一张图就什么都不做：重复写入会把一个正在被读的文件短暂截断
      if (existsSync(path)) return { id };

      mkdirSync(dir, { recursive: true });
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        // 先写临时文件再 rename：中途崩溃不会留下一个"看起来存在、其实写了一半"的图，
        // 而半截 PNG 一旦被浏览器缓存一年（immutable），就再也纠正不回来了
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
  };
}
