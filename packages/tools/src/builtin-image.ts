import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ImageSize, ToolDefinition, ToolResult } from "./types.js";

/**
 * 生成图片。
 *
 * 和别的工具最不一样的一点：**它花钱**。每调一次都是真金白银（一张图几毛到几块），
 * 所以决定"要不要调"之前先看用户说没说要图，而 decide.ts 里这条一律要用户点头。
 */

/** 图片落在工作区的哪个目录。用户打开工作区就能看到，不是藏在数据目录里 */
const OUTPUT_DIR = "generated";
/** 文件名里的 slug 上限：再长就会撞上 Windows 的路径长度限制，也没人读得完 */
const SLUG_MAX_CHARS = 40;

const GenerateImageInput = z.object({
  prompt: z
    .string()
    .min(1)
    .max(2000)
    .describe("要画什么，写清楚主体、风格、构图。这段会原样发给生图模型，写得越具体越接近你想要的"),
  size: z
    .enum(["1k", "2k", "4k"])
    .optional()
    .describe("分辨率档：不传就是 1k（1024×1024，最便宜）。只有用户明确要求高分辨率才用 2k 或 4k——那会明显更贵"),
});

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * PNG 头里的像素宽高。
 *
 * 为什么要它：attachment 片段带上宽高，渲染器的 <img> 才能在解码之前就把那一行撑好；
 * 否则虚拟滚动先按"图还没加载"排一遍，解码出来再跳一次。字节就在手里，不必再读盘或再下载。
 *
 * 布局：8 字节签名 | 4 字节块长 | 4 字节类型 "IHDR" | 4 字节宽 | 4 字节高 …
 * 认不出就返回 null——**宁可不带，也不编一个尺寸**（错的宽高比没有更糟）。
 */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  // 到第 24 字节才够读完 IHDR 里的宽高
  if (bytes.length < 24) return null;
  // 签名与块类型都核一遍：任意二进制（网关也可能回 JPEG）不该被当成 PNG 读出两个随机数
  if (bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  if (bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  // 0 不是合法像素数（PNG 规范要求 ≥1）：读成 0 就当没读出来
  return width > 0 && height > 0 ? { width, height } : null;
}

/** yyyymmdd-hhmmss（本地时间：用户在自己机器上找文件，认的是这个） */
function timeStamp(now: Date): string {
  return (
    String(now.getFullYear()) +
    pad2(now.getMonth() + 1) +
    pad2(now.getDate()) +
    "-" +
    pad2(now.getHours()) +
    pad2(now.getMinutes()) +
    pad2(now.getSeconds())
  );
}

/**
 * prompt → 文件名片段。
 *
 * 去掉路径分隔符与控制字符是**硬要求**（这个名字要拼进路径），其余只是让文件名好认：
 * 中文原样留着——转成拼音或一串 hash 之后，用户在文件管理器里就找不到那张图了。
 */
function slugOf(prompt: string): string {
  const flat = prompt
    .normalize("NFKC")
    // 控制字符：换行、制表、以及各种不可见的分隔符（\p{Cc} = Unicode 的"控制"类）
    .replace(/\p{Cc}+/gu, "")
    // 路径分隔符与 Windows 保留字符：拼进路径就是意外
    .replace(/[\\/:*?"<>|]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/[-.]+$/, "");
  const clipped = Array.from(flat).slice(0, SLUG_MAX_CHARS).join("");
  return clipped === "" ? "image" : clipped;
}

export const generateImageTool: ToolDefinition<z.infer<typeof GenerateImageInput>> = {
  name: "generate_image",
  description:
    "根据一段描述生成一张图片，存到工作区的 generated/ 目录，并在回复里显示。用户说「画一张…」「配个图」「做个海报/头像」时用它。" +
    "注意：**每次调用都会真的花钱**（一张图几毛到几块），所以只在用户确实要图时才调，不要为了试探或凑例子去调。" +
    "size 只是**请求值**：有的网关会忽略它（实测某网关请求 1024 实得 1254×1254、请求 2048 实得 1312×1199），" +
    "所以**不要向用户承诺几 K 或具体宽高**，实际尺寸看返回里的 width/height。" +
    "默认用 1k（最便宜），只有用户明确要求大图才用 2k / 4k。画之前先用一句话把要画的内容说清楚。",
  inputSchema: GenerateImageInput,
  // 图片字节来自网关（出网），落盘要写工作区（写盘）
  capabilities: ["fs.write", "net.outbound"],
  groups: ["image"],
  minTier: "workspace",
  // 生图网关一张图要 60–120 秒，宿主那边的 HTTP 超时是 240 秒：这里必须比它更松，
  // 否则工具先超时，用户拿到的是一句"工具超时"而不是"图画好了但没存下来"
  // 宿主那边的 HTTP 超时是 420 秒：工具必须比它更松，否则用户拿到的是"工具超时"
  // 而不是"图画好了但没存下来"。而且这张图的钱已经花了。
  timeoutMs: 480_000,
  outputBudgetChars: 500,
  async execute(input, ctx): Promise<ToolResult> {
    const images = ctx.images;
    if (images === undefined) {
      return {
        content: "宿主没有提供生图能力，画不了。告诉用户：需要到「设置 → 生图」配一个生图网关。",
        isError: true,
      };
    }

    const size: ImageSize = input.size ?? "1k";
    let bytes: Buffer;
    try {
      // ctx.signal 一路带到宿主：用户点「停止」时那次 fetch 才会真的被掐掉
      const generated = await images.generate({ prompt: input.prompt, size, signal: ctx.signal });
      bytes = generated.bytes;
    } catch (error) {
      /**
       * 用户按了停止：文案必须诚实。
       *
       * 请求已经发出去了，网关那边**可能已经计费**——写成"已取消/没花钱"，
       * 用户会以为这次白停了，下次照样点。所以这句不用"生图失败："开头：
       * 那不是一次没花钱的失败。
       */
      if (ctx.signal.aborted) {
        return { content: "生成被停止了（网关那边可能已经计费）。这张图没有拿到，也没有存下来。", isError: true };
      }
      // 宿主的 message 已经是人话（未配置 / 401 / 429 / 超时 …），原样转述给模型
      const message = error instanceof Error ? error.message : String(error);
      return { content: "生图失败：" + message, isError: true };
    }
    if (bytes.length === 0) {
      return { content: "生图失败：网关回了一张空图，什么都没存。", isError: true };
    }

    /**
     * 除了宿主的 blob，还往工作区写一份。
     *
     * blob 在数据目录里（界面靠它显示，<img src> 打不开数据目录），而用户想拿走这张图时
     * 找的是工作区——他不会去翻 AppData。两份内容一样，代价是几十上百 KB。
     */
    const rel = OUTPUT_DIR + "/" + timeStamp(new Date()) + "-" + slugOf(input.prompt) + ".png";
    const abs = join(ctx.workspaceRoot, rel);
    try {
      mkdirSync(join(ctx.workspaceRoot, OUTPUT_DIR), { recursive: true });
      // 先写临时文件再 rename：中途被杀不会留下半张图
      const tmp = abs + ".tmp";
      writeFileSync(tmp, bytes);
      renameSync(tmp, abs);
    } catch (error) {
      // 图已经生成（钱已经花了）：把它取不回来的原因说清楚，别让用户以为白画了
      const message = error instanceof Error ? error.message : String(error);
      const id = createHash("sha256").update(bytes).digest("hex");
      return {
        content:
          "图画好了（id " +
          id.slice(0, 8) +
          "），但写不进工作区：" +
          message +
          "。回复里用 /v1/blobs/" +
          id +
          " 显示它，并告诉用户工作区不可写。",
        isError: true,
      };
    }

    // id 与宿主的 blob 是同一套算法（sha256(内容)），所以那边存的就是这一张
    const id = createHash("sha256").update(bytes).digest("hex");
    // 宽高给宿主拼 attachment 用；读不出来就不带这两个字段（见 pngSize）
    const dims = pngSize(bytes);
    return {
      content: JSON.stringify({
        ok: true,
        imageUrl: "/v1/blobs/" + id,
        path: abs,
        bytes: bytes.length,
        ...(dims === null ? {} : dims),
      }),
      // 写给界面与审计：这一轮动了哪个文件（模型只看 content）
      meta: { filesChanged: [abs] },
    };
  },
};

export const IMAGE_TOOLS: readonly ToolDefinition[] = [generateImageTool];
