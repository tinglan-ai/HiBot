import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UpdateDownloadResult } from "@hibot/protocol";

/**
 * 下载并校验更新包。
 *
 * 本版只做到"下载 + 校验 + 告诉用户文件在哪"，**不安装**：未签名的产物装上去
 * 也会被 SmartScreen 拦（《30-工程/04》§4），本机验不了的事不写成已实现。
 *
 * 整条链路有三个不能省的地方：
 * 1. **流式**写盘：安装包几十到几百 MB，整段读进内存会在低配机器上直接 OOM；
 * 2. **边写边算摘要**：写完再读一遍等于把磁盘 IO 翻倍，而这一步在慢盘上最贵；
 * 3. **先写临时文件再 rename**：中途断网/超时不会留下"看着像好的半个安装包"。
 */
export const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * 只取 basename。
 *
 * 清单里的 path 来自网络，一个 "../" 就能让文件写到下载目录之外——
 * 更新源是"能往用户机器上放文件"的通道，这里必须按不可信输入处理。
 */
export function safeFileName(file: string): string | null {
  const name = basename(file.trim());
  if (name === "" || name === "." || name === "..") return null;
  // Windows 上还多一层：分隔符、设备保留字符、控制字符都不该出现在文件名里
  if (/[\\/:*?"<>|]/.test(name)) return null;
  // 控制字符单列一条判断：写进正则字面量会让 lint 的 no-control-regex 报警，
  // 而这条检查本身是要保留的（含 \u0000 的名字在 Windows 上会直接让写文件失败）
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
  }
  return name;
}

export async function downloadUpdate(input: {
  version: string;
  /** 清单里的安装包文件名（调用方从下载地址取尾段传入） */
  fileName: string;
  /** 清单里声明的 sha512，base64 */
  sha512: string;
  size?: number;
  downloadUrl: string;
  /** 落盘目录，通常是 <dataDir>/downloads */
  targetDir: string;
}): Promise<UpdateDownloadResult> {
  const name = safeFileName(input.fileName);
  if (name === null) {
    return { state: "rejected", version: input.version, reason: "清单里的文件名不合法" };
  }

  const finalPath = join(input.targetDir, name);
  const tempPath = `${finalPath}.part`;
  try {
    await mkdir(input.targetDir, { recursive: true });
  } catch {
    return { state: "unavailable", reason: "建不了下载目录" };
  }
  await rm(tempPath, { force: true }).catch(() => undefined);

  let response: Response;
  try {
    response = await fetch(input.downloadUrl, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      const minutes = Math.round(DOWNLOAD_TIMEOUT_MS / 60_000);
      return { state: "unavailable", reason: `更新包下载超时（超过 ${minutes} 分钟）` };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { state: "unavailable", reason: `连不上下载地址：${detail}` };
  }

  if (!response.ok) {
    return { state: "unavailable", reason: `下载地址返回 HTTP ${response.status}` };
  }
  if (response.body === null) {
    return { state: "unavailable", reason: "下载地址没有返回内容" };
  }

  const hash = createHash("sha512");
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(response.body as never), tap, createWriteStream(tempPath));
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    return { state: "unavailable", reason: `下载中断：${detail}` };
  }

  const digest = hash.digest("base64");
  if (digest !== input.sha512) {
    // 不一致就是不能装的东西：删掉，且把"为什么"说清楚（用户可能以为只是网络问题）
    await rm(tempPath, { force: true }).catch(() => undefined);
    return {
      state: "rejected",
      version: input.version,
      reason: "下载到的文件与清单里的 sha512 对不上，已删除（可能是源被换过或传输被改）",
    };
  }
  if (input.size !== undefined && bytes !== input.size) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    return { state: "rejected", version: input.version, reason: "下载文件大小与清单不一致，已删除" };
  }

  try {
    await rename(tempPath, finalPath);
  } catch {
    await rm(tempPath, { force: true }).catch(() => undefined);
    return { state: "unavailable", reason: "文件校验通过但落盘失败（可能同名文件正被占用）" };
  }
  return { state: "downloaded", version: input.version, path: finalPath, bytes };
}
