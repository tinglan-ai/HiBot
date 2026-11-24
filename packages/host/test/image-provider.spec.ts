import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createImageProvider, ImageGenError } from "../src/image-provider.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";

/**
 * 生图网关的替身。
 *
 * **一条真实请求都不许发**：一张图是真钱，而这里要测的正是"发出去的是什么"。
 * 所以全部用注入的假 fetch，连地址都是 example.com。
 */

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png")]);
const API_KEY = ["sk", "test", "img", "1234"].join("-");
const BASE_URL = "https://gw.example.com/v1";

type Provider = ReturnType<typeof createImageProvider>;
type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

function harness(handler: Handler) {
  const dataDir = mkdtempSync(join(tmpdir(), "hibot-image-provider-"));
  dirs.push(dataDir);
  const secrets = createSecretStore({ dataDir, box: createMemorySecretBox() });
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  const provider = createImageProvider({ dataDir, secrets, fetchImpl, timeoutMs: 1_000 });
  return { dataDir, secrets, provider, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const b64Response = (): Response =>
  json({ created: 1, background: "opaque", data: [{ b64_json: PNG.toString("base64") }] });

const save = (provider: Provider, apiKey?: string) =>
  provider.save({
    baseURL: BASE_URL,
    model: "gpt-image-2.6-sunburst",
    size: "1k",
    ...(apiKey === undefined ? {} : { apiKey }),
  });

/** 读盘上的 keyId（配置视图里没有它，这是刻意的：界面不需要文件名） */
function keyIdOnDisk(dataDir: string): string | null {
  const raw = JSON.parse(readFileSync(join(dataDir, "image.json"), "utf8")) as { keyId?: unknown };
  return typeof raw.keyId === "string" ? raw.keyId : null;
}

describe("生图网关：请求形状", () => {
  it("POST {baseURL}/images/generations，尺寸换算成像素，PNG 存进 blob", async () => {
    const { dataDir, provider, calls } = harness(b64Response);
    save(provider, API_KEY);

    const { bytes } = await provider.generate({ prompt: "一只雪地里的橘猫", size: "1k" });
    expect(bytes.equals(PNG)).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(BASE_URL + "/images/generations");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      model: "gpt-image-2.6-sunburst",
      prompt: "一只雪地里的橘猫",
      n: 1,
      size: "1024x1024",
    });
    const sent = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(sent.authorization).toBe("Bearer " + API_KEY);
    // 宿主存的 blob 就是工具要引用的那张：文件名 = 内容的 sha256
    expect(readdirSync(join(dataDir, "blobs-images"))).toEqual([
      createHash("sha256").update(PNG).digest("hex") + ".png",
    ]);
  });

  it("2k / 4k 换算成 2048 / 4096", async () => {
    for (const [size, pixels] of [
      ["2k", "2048x2048"],
      ["4k", "4096x4096"],
    ] as const) {
      const { provider, calls } = harness(b64Response);
      save(provider, API_KEY);
      await provider.generate({ prompt: "海报", size });
      expect(JSON.parse(String(calls[0]?.init?.body)).size, size).toBe(pixels);
    }
  });

  it("网关只给 url 时自己下载下来（临时链接会过期，不能只记地址）", async () => {
    const { provider, calls } = harness((url) =>
      url.endsWith("/images/generations")
        ? json({ data: [{ url: "https://cdn.example.com/a.png" }] })
        : new Response(PNG, { headers: { "content-type": "image/png" } }),
    );
    save(provider, API_KEY);
    const { bytes } = await provider.generate({ prompt: "猫", size: "1k" });
    expect(bytes.equals(PNG)).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([BASE_URL + "/images/generations", "https://cdn.example.com/a.png"]);
  });
});

describe("生图网关：失败要说人话", () => {
  it("没配置就明说去哪里配，且一条请求都不发", async () => {
    const { provider, calls } = harness(b64Response);
    await expect(provider.generate({ prompt: "猫", size: "1k" })).rejects.toThrow(/设置 → 生图/);
    expect(calls).toHaveLength(0);
  });

  it("401 指向密钥，而不是让用户去猜模型名", async () => {
    const { provider } = harness(() => json({ error: { message: "invalid api key" } }, 401));
    save(provider, API_KEY);
    const error = (await provider.generate({ prompt: "猫", size: "1k" }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(ImageGenError);
    expect(error.message).toContain("401");
    expect(error.message).toContain("API Key");
  });

  it("429 说明是限流、图没生成（这次不算钱）", async () => {
    const { provider } = harness(() => json({ error: { message: "rate limited" } }, 429));
    save(provider, API_KEY);
    await expect(provider.generate({ prompt: "猫", size: "1k" })).rejects.toThrow(/限流/);
  });

  it("400 把网关的原话带出来，但**密钥必须脱敏**", async () => {
    const leak = ["sk", "leak", "abcdef123456"].join("-");
    const { provider } = harness(() =>
      json({ error: { message: "bad request for " + leak + " (model not found)" } }, 400),
    );
    save(provider, API_KEY);
    const error = (await provider.generate({ prompt: "猫", size: "1k" }).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("这个请求不行");
    expect(error.message).toContain("model not found");
    expect(error.message).not.toContain(leak);
    expect(error.message).toContain("sk-***");
  });

  it("超时说清等了多久，且不冒充成'网关坏了'", async () => {
    const { provider } = harness(() => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    });
    save(provider, API_KEY);
    await expect(provider.generate({ prompt: "猫", size: "1k" })).rejects.toThrow(/超时/);
  });

  it("data 里既没有 b64_json 也没有 url 时不写空文件", async () => {
    const { dataDir, provider } = harness(() => json({ data: [{}] }));
    save(provider, API_KEY);
    await expect(provider.generate({ prompt: "猫", size: "1k" })).rejects.toThrow(/b64_json/);
    expect(readdirSync(dataDir)).not.toContain("blobs-images");
  });
});

describe("生图配置的存取", () => {
  it("没配过：configured=false，size 默认 1k", () => {
    const { provider } = harness(b64Response);
    expect(provider.settings()).toEqual({ configured: false, baseURL: "", model: "", size: "1k", keyTail: null });
  });

  it("存完就是 configured，只有尾号没有明文", () => {
    const { provider } = harness(b64Response);
    const settings = save(provider, API_KEY);
    expect(settings.configured).toBe(true);
    expect(settings.baseURL).toBe(BASE_URL);
    expect(settings.keyTail).toBe("1234");
    expect(JSON.stringify(settings)).not.toContain(API_KEY);
  });

  it("不传 apiKey 时不改密钥；换了就删掉旧密文", () => {
    const { dataDir, secrets, provider } = harness(b64Response);
    save(provider, API_KEY);
    const originalKeyId = keyIdOnDisk(dataDir);
    expect(originalKeyId).not.toBeNull();

    // 只改模型与尺寸：密钥必须原样留着
    save(provider);
    expect(keyIdOnDisk(dataDir)).toBe(originalKeyId);
    expect(provider.settings().keyTail).toBe("1234");

    provider.save({
      baseURL: BASE_URL,
      model: "gpt-image-2.6-sunburst",
      size: "2k",
      apiKey: ["sk", "test", "img", "9999"].join("-"),
    });
    expect(provider.settings().keyTail).toBe("9999");
    expect(provider.settings().size).toBe("2k");
    expect(keyIdOnDisk(dataDir)).not.toBe(originalKeyId);
    // 旧密文必须删掉：留着就是永远解不开的垃圾
    expect(secrets.get(originalKeyId ?? "")).toBeNull();
  });
});
