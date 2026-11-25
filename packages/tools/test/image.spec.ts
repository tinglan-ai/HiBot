import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../src/all-tools.js";
import { generateImageTool } from "../src/builtin-image.js";
import type { ImageGenerator, ImageSize, ToolContext } from "../src/types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-image-tool-"));
  dirs.push(dir);
  return dir;
}

/** 一个只有 PNG 签名的小字节串：工具不校验像素，只保证"非空 + 能落盘" */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("body")]);

/**
 * 一个真 PNG 的头（33 字节：签名 + IHDR + CRC 位置）。
 *
 * 工具只读前 24 字节里的宽高，不需要像素数据也不需要 CRC——写真的头部数据就够了，
 * 比造一张真图更省事，也不会因为"字节其实是假的"而掩盖解析错误。
 */
function pngHeader(width: number, height: number): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8); // IHDR 数据长度
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  head[24] = 8; // bit depth
  head[25] = 6; // color type（RGBA）
  return head;
}

function context(root: string, images?: ImageGenerator): ToolContext {
  const base: ToolContext = { workspaceRoot: root, tier: "workspace", signal: new AbortController().signal };
  return images === undefined ? base : { ...base, images };
}

/** 记下每次调用的参数，好断言"默认 1k"与"尺寸透传" */
function recorder(bytes: Buffer = PNG): { images: ImageGenerator; calls: Array<{ prompt: string; size: ImageSize }> } {
  const calls: Array<{ prompt: string; size: ImageSize }> = [];
  return {
    calls,
    images: {
      async generate(input) {
        calls.push(input);
        return { bytes };
      },
    },
  };
}

describe("generate_image：成功路径", () => {
  it("把 PNG 写进工作区 generated/，并回一份字段齐全的 JSON", async () => {
    const root = tempRoot();
    const { images, calls } = recorder();
    const result = await generateImageTool.execute({ prompt: "一只在雪地里的橘猫" }, context(root, images));

    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(result.content) as { ok: boolean; imageUrl: string; path: string; bytes: number };
    expect(payload.ok).toBe(true);
    // id 是内容的 sha256：宿主那边用同一份内容存 blob，两边算出来必须一致
    expect(payload.imageUrl).toMatch(/^\/v1\/blobs\/[a-f0-9]{64}$/);
    expect(payload.bytes).toBe(PNG.length);

    const files = readdirSync(join(root, "generated"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{8}-\d{6}-.+\.png$/);
    expect(payload.path.endsWith(files[0] ?? "")).toBe(true);
    expect(readFileSync(payload.path).equals(PNG)).toBe(true);
    expect(result.meta?.filesChanged).toEqual([payload.path]);
  });

  it("不传 size 时用 1k（最便宜那档），传了就原样透传", async () => {
    const root = tempRoot();
    const { images, calls } = recorder();
    await generateImageTool.execute({ prompt: "a cat" }, context(root, images));
    await generateImageTool.execute({ prompt: "a cat", size: "4k" }, context(root, images));
    expect(calls.map((c) => c.size)).toEqual(["1k", "4k"]);
  });

  it("文件名里的路径分隔符与控制字符被去掉：prompt 里塞 \"../\" 也逃不出 generated/", async () => {
    const root = tempRoot();
    const { images } = recorder();
    const hostile = "../../evil\\name\nwith\u0007bell/../x";
    const result = await generateImageTool.execute({ prompt: hostile }, context(root, images));
    const payload = JSON.parse(result.content) as { path: string };
    const files = readdirSync(join(root, "generated"));
    expect(files).toHaveLength(1);
    expect(files[0]).not.toContain("/");
    expect(files[0]).not.toContain("\\");
    expect(payload.path.startsWith(join(root, "generated"))).toBe(true);
    // 工作区里除了 generated/ 不该冒出别的东西
    expect(readdirSync(root)).toEqual(["generated"]);
  });
});

describe("generate_image：宽高（给 attachment 用）", () => {
  it("PNG 头里的宽高写进回执：渲染器才能在解码前把那一行撑好", async () => {
    const root = tempRoot();
    const { images } = recorder(pngHeader(1024, 768));
    const result = await generateImageTool.execute({ prompt: "海报" }, context(root, images));

    const payload = JSON.parse(result.content) as { width?: number; height?: number; bytes: number };
    expect(payload.width).toBe(1024);
    expect(payload.height).toBe(768);
    // 图本身照旧落盘（回执里多两个数字不该改变落盘那一步）
    expect(payload.bytes).toBe(pngHeader(1024, 768).length);
  });

  it("不是 PNG / 头被截断 / 宽高是 0：不带这两个字段（宁缺勿编）", async () => {
    const cases: Array<{ name: string; bytes: Buffer }> = [
      { name: "只有签名", bytes: PNG },
      { name: "被截断的签名", bytes: Buffer.from([0x89, 0x50]) },
      { name: "JPEG", bytes: Buffer.from("ffd8ffe000104a464946", "hex") },
      { name: "宽高是 0", bytes: pngHeader(0, 0) },
    ];
    for (const { name, bytes } of cases) {
      const root = tempRoot();
      const { images } = recorder(bytes);
      const result = await generateImageTool.execute({ prompt: "猫" }, context(root, images));
      const payload = JSON.parse(result.content) as Record<string, unknown>;
      expect("width" in payload, name).toBe(false);
      expect("height" in payload, name).toBe(false);
    }
  });
});

describe("generate_image：能用「停止」中断", () => {
  it("把 ctx.signal 原样带下去：宿主据此才掐得掉那次请求", async () => {
    const root = tempRoot();
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const images: ImageGenerator = {
      async generate(input) {
        seen = input.signal;
        return { bytes: PNG };
      },
    };

    await generateImageTool.execute(
      { prompt: "猫" },
      { workspaceRoot: root, tier: "workspace", signal: controller.signal, images },
    );
    expect(seen).toBe(controller.signal);
  });

  it("被停止时的文案说清「可能已经计费」，不粉饰成没花钱", async () => {
    const root = tempRoot();
    const controller = new AbortController();
    const result = await generateImageTool.execute(
      { prompt: "猫" },
      {
        workspaceRoot: root,
        tier: "workspace",
        signal: controller.signal,
        images: {
          async generate() {
            // 真实序列：用户点停止 → ctx.signal 中断 → 宿主那边的 fetch 抛错
            controller.abort();
            throw new DOMException("This operation was aborted", "AbortError");
          },
        },
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("生成被停止了");
    // 钱可能已经花出去了：不能让用户以为"停了就没花钱"
    expect(result.content).toContain("可能已经计费");
    expect(result.content).not.toContain("没花钱");
    // 一个字节都没拿到：不该有任何文件落盘
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("generate_image：失败要给人话", () => {
  it("宿主没注入生图能力时明说，不假装画了一张", async () => {
    const root = tempRoot();
    const result = await generateImageTool.execute({ prompt: "猫" }, context(root));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("宿主没有提供生图能力");
    expect(result.content).toContain("设置");
  });

  it("未配置/401/限流/超时/空 data：宿主的原话原样转述", async () => {
    const root = tempRoot();
    const messages = [
      "还没有配置生图网关。到「设置 → 生图」填上网关地址、模型名和 API Key。",
      "生图网关不认这个密钥（HTTP 401）。到「设置 → 生图」检查 API Key。",
      "生图网关卡在限流（HTTP 429），过一两分钟再试。",
      "生图超时了：240 秒内没拿到图。",
      "生图网关返回里既没有 b64_json 也没有 url，拿不到这张图。",
    ];
    for (const message of messages) {
      const result = await generateImageTool.execute(
        { prompt: "猫" },
        context(root, {
          async generate() {
            throw new Error(message);
          },
        }),
      );
      expect(result.isError, message).toBe(true);
      expect(result.content, message).toContain(message);
    }
    // 一个都没成功：不该有任何文件落盘
    expect(readdirSync(root)).toEqual([]);
  });

  it("网关回了 0 字节也当失败，不写一个空文件", async () => {
    const root = tempRoot();
    const result = await generateImageTool.execute(
      { prompt: "猫" },
      context(root, { async generate() { return { bytes: Buffer.alloc(0) }; } }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("空图");
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("generate_image：注册与描述", () => {
  it("在工具全表里，单独一组 image，且描述里写清了会花钱与默认 1k", () => {
    const tool = ALL_TOOLS.find((t) => t.name === "generate_image");
    expect(tool).toBeDefined();
    expect(tool?.groups).toEqual(["image"]);
    expect(tool?.minTier).toBe("workspace");
    expect(tool?.description).toContain("花钱");
    expect(tool?.description).toContain("1k");
  });
});
