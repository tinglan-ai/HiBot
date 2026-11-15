import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvatarUploadInput } from "@hibot/protocol";

/** 服务端只认 PNG：JPG/WebP 换扩展名就能混进来，而 IHDR 校验是真验证 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
/** base64 先按字符集卡一遍：Buffer.from 会静默忽略非法字符，不卡等于接受半截垃圾 */
const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/;
/** 单张解码后的上限。128px 的 PNG 撑死几十 KB，2MB 已经很宽松了 */
const MAX_BYTES = 2 * 1024 * 1024;

/** 三档尺寸与字段的对应关系写死在这里：上传接口不提供"自定义尺寸" */
const SIZE_FIELDS = [
  { key: "s32", size: 32 },
  { key: "s64", size: 64 },
  { key: "s128", size: 128 },
] as const;

/** 校验失败（而不是磁盘错误）：路由据此回 400，不把用户输入问题伪装成 500 */
export class AvatarValidationError extends Error {}

export interface AvatarStore {
  put(input: AvatarUploadInput): { id: string };
  get(id: string, size: number): { bytes: Uint8Array; contentType: "image/png" } | null;
}

/**
 * 从 dataURL 里取出 PNG 字节并验尺寸。
 *
 * 只验 PNG 签名 + IHDR 里的宽高，不完整解码：图片已经在浏览器里被 canvas 裁过，
 * 这里防的是"伪造 dataURL 声明一个尺寸、实际塞另一个尺寸"的请求。
 */
function decodePngDataUrl(value: string, expected: number): Buffer {
  if (!value.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new AvatarValidationError("头像必须是 PNG 格式的 dataURL。");
  }
  const body = value.slice(PNG_DATA_URL_PREFIX.length);
  if (!BASE64_BODY.test(body)) {
    throw new AvatarValidationError("头像 dataURL 不是合法的 base64。");
  }
  const bytes = Buffer.from(body, "base64");
  if (bytes.length === 0) throw new AvatarValidationError("头像内容为空。");
  if (bytes.length > MAX_BYTES) {
    throw new AvatarValidationError("头像解码后不能超过 2MB。");
  }
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new AvatarValidationError("头像不是有效的 PNG 图片。");
  }
  // IHDR 必须是第一个 chunk 且长度 13；不校验 CRC 也能挡住改宽高的伪造
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    throw new AvatarValidationError("头像 PNG 缺少 IHDR。");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width !== expected || height !== expected) {
    throw new AvatarValidationError(`${expected}px 头像的宽高必须正好是 ${expected}×${expected}。`);
  }
  return bytes;
}

/**
 * 内容寻址的头像 blob。
 *
 * 同一张图永远得到同一个 id：用户上传十次同一张头像，磁盘上只有一份。
 * 文件按 `<id>-<size>.png` 落盘，get 只接受 64 位 hex 与三档尺寸，
 * 从而杜绝 `../` 这类路径穿越——就算 id 是用户传进来的，也拼不出目录外路径。
 */
export function createAvatarStore(dir: string): AvatarStore {
  mkdirSync(dir, { recursive: true });

  return {
    put(input) {
      const decoded = SIZE_FIELDS.map(({ key, size }) => ({
        size,
        bytes: decodePngDataUrl(input[key], size),
      }));
      const s128 = decoded.find((item) => item.size === 128)?.bytes;
      // 前面刚按 s128 解过一遍，取不到只可能是代码改坏了
      if (!s128) throw new Error("128px 头像缺失");
      const id = createHash("sha256").update(s128).digest("hex");

      const tmpPaths: string[] = [];
      try {
        for (const item of decoded) {
          const finalPath = join(dir, `${id}-${item.size}.png`);
          const tmpPath = `${finalPath}.${process.pid}.${randomUUID()}.tmp`;
          // 先写临时文件再 rename：中途崩溃不会留下一个"看起来存在、其实写了一半"的图
          writeFileSync(tmpPath, item.bytes);
          tmpPaths.push(tmpPath);
        }
        for (const [index, item] of decoded.entries()) {
          const tmpPath = tmpPaths[index];
          if (!tmpPath) throw new Error("头像临时文件缺失");
          renameSync(tmpPath, join(dir, `${id}-${item.size}.png`));
        }
      } catch (error) {
        for (const tmpPath of tmpPaths) {
          try {
            rmSync(tmpPath, { force: true });
          } catch {
            /* 清理失败不该盖住真正的磁盘错误 */
          }
        }
        throw error;
      }

      return { id };
    },

    get(id, size) {
      // 先卡格式再拼路径：size 来自 query，不校验就能拼出 ../ 或任意文件名
      if (!/^[a-f0-9]{64}$/.test(id)) return null;
      if (size !== 32 && size !== 64 && size !== 128) return null;
      try {
        const bytes = readFileSync(join(dir, `${id}-${size}.png`));
        return { bytes, contentType: "image/png" };
      } catch {
        return null;
      }
    },
  };
}
