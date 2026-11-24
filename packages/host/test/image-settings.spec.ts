import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  EMPTY_IMAGE_CONFIG,
  imageConfigPath,
  readImageConfig,
  writeImageConfig,
  type ImageConfig,
} from "../src/image-config.js";
import { auth, makeHost } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-image-cfg-"));
  dirs.push(dir);
  return dir;
}

function sample(over: Partial<ImageConfig> = {}): ImageConfig {
  return {
    baseURL: "https://api.inai.top/v1",
    model: "gpt-image-2.6-sunburst",
    size: "2k",
    keyId: "k-1",
    keyTail: "1234",
    ...over,
  };
}

describe("生图配置：image.json 读写", () => {
  it("写进去什么就读出什么", () => {
    const dir = tempDir();
    writeImageConfig(dir, sample());
    expect(readImageConfig(dir)).toEqual(sample());
  });

  it("文件不存在时是空配置，size 默认 1k（最便宜那档）", () => {
    const dir = tempDir();
    expect(readImageConfig(dir)).toEqual(EMPTY_IMAGE_CONFIG);
    expect(EMPTY_IMAGE_CONFIG.size).toBe("1k");
  });

  it("坏 JSON、不是对象、半截文件一律退回空配置，**不抛**（这是启动路径）", () => {
    for (const body of ["{ 不是 json", "", "[]", "null", '"字符串"', "123"]) {
      const dir = tempDir();
      writeFileSync(imageConfigPath(dir), body, "utf8");
      expect(readImageConfig(dir), body).toEqual(EMPTY_IMAGE_CONFIG);
    }
  });

  it("size 不认识就整份作废：不猜档位（猜成 4k 会让用户多花几倍的钱）", () => {
    const dir = tempDir();
    writeFileSync(imageConfigPath(dir), JSON.stringify({ ...sample(), size: "8k" }), "utf8");
    expect(readImageConfig(dir)).toEqual(EMPTY_IMAGE_CONFIG);
  });

  it("字段类型不对也整份作废", () => {
    const cases: Array<Record<string, unknown>> = [
      { ...sample(), model: 123 },
      { ...sample(), baseURL: null },
      { ...sample(), keyId: 42 },
      { ...sample(), keyTail: [] },
    ];
    for (const body of cases) {
      const dir = tempDir();
      writeFileSync(imageConfigPath(dir), JSON.stringify(body), "utf8");
      expect(readImageConfig(dir), JSON.stringify(body)).toEqual(EMPTY_IMAGE_CONFIG);
    }
  });
});

describe("GET/PUT /v1/settings/image", () => {
  it("没配过：configured=false、size=1k、keyTail=null", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/settings/image", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, baseURL: "", model: "", size: "1k", keyTail: null });
    host.db.close();
  });

  it("保存后 configured=true，且响应里**没有明文密钥**（GET 也一样）", async () => {
    const host = makeHost();
    const secret = ["sk", "test", "img", "1234"].join("-");
    const saved = await host.app.request("/v1/settings/image", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        baseURL: "https://api.inai.top/v1/",
        model: "gpt-image-2.6-sunburst",
        size: "2k",
        apiKey: secret,
      }),
    });
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    expect(savedText).not.toContain(secret);

    const body = JSON.parse(savedText) as Record<string, unknown>;
    expect(body.configured).toBe(true);
    expect(body.keyTail).toBe("1234");
    // 尾斜杠去掉：拼 /images/generations 才不会变成 //images
    expect(body.baseURL).toBe("https://api.inai.top/v1");
    expect(body.size).toBe("2k");
    expect(body.keyId).toBeUndefined();

    const got = await host.app.request("/v1/settings/image", { headers: auth });
    const gotText = await got.text();
    expect(gotText).not.toContain(secret);
    expect(JSON.parse(gotText)).toEqual(body);
    host.db.close();
  });

  it("不传 apiKey = 不改密钥：keyTail 与盘上的 keyId 都不变", async () => {
    const host = makeHost();
    await host.app.request("/v1/settings/image", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ baseURL: "https://gw.example.com/v1", model: "m1", size: "1k", apiKey: ["sk", "test", "img", "1111"].join("-") }),
    });
    const first = readImageConfig(host.dataDir);
    expect(first.keyTail).toBe("1111");

    const again = await host.app.request("/v1/settings/image", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ baseURL: "https://gw.example.com/v1", model: "m2", size: "4k" }),
    });
    const second = readImageConfig(host.dataDir);
    expect(second.model).toBe("m2");
    expect(second.size).toBe("4k");
    expect(second.keyId).toBe(first.keyId);
    expect(second.keyTail).toBe("1111");
    expect(host.secrets.get(first.keyId ?? "")).toBe("sk-test-img-1111");
    expect((await again.json()) as Record<string, unknown>).toMatchObject({ keyTail: "1111", configured: true });
    host.db.close();
  });

  it("换密钥时旧密文被删（不留永远解不开的孤儿）", async () => {
    const host = makeHost();
    const put = (apiKey: string) =>
      host.app.request("/v1/settings/image", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ baseURL: "https://gw.example.com/v1", model: "m", size: "1k", apiKey }),
      });
    await put("sk-test-old-9999");
    const oldKeyId = readImageConfig(host.dataDir).keyId;
    expect(oldKeyId).not.toBeNull();

    await put("sk-test-new-8888");
    const fresh = readImageConfig(host.dataDir);
    expect(fresh.keyId).not.toBe(oldKeyId);
    expect(fresh.keyTail).toBe("8888");
    expect(host.secrets.get(oldKeyId ?? "")).toBeNull();
    expect(host.secrets.get(fresh.keyId ?? "")).toBe("sk-test-new-8888");
    host.db.close();
  });

  it("四种非法输入都是 400 + 中文 detail，且什么都没写进磁盘", async () => {
    const host = makeHost();
    const cases = [
      // 协议不对
      { baseURL: "ftp://gw.example.com", model: "m", size: "1k" },
      // 长得像 URL 但解析不了
      { baseURL: "https://%", model: "m", size: "1k" },
      // 模型为空
      { baseURL: "https://gw.example.com/v1", model: "", size: "1k" },
      // 尺寸不在三档里
      { baseURL: "https://gw.example.com/v1", model: "m", size: "8k" },
    ];
    for (const body of cases) {
      const res = await host.app.request("/v1/settings/image", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      const problem = (await res.json()) as { code?: string; detail?: string };
      expect(problem.code).toBe("VALIDATION_FAILED");
      expect(problem.detail ?? "").toMatch(/[\u4e00-\u9fa5]/);
      expect(readImageConfig(host.dataDir), JSON.stringify(body)).toEqual(EMPTY_IMAGE_CONFIG);
    }
    host.db.close();
  });

  it("空串与纯空白的 apiKey 都是 400（不是'不改'）", async () => {
    const host = makeHost();
    for (const apiKey of ["", "   "]) {
      const res = await host.app.request("/v1/settings/image", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ baseURL: "https://gw.example.com/v1", model: "m", size: "1k", apiKey }),
      });
      expect(res.status, JSON.stringify(apiKey)).toBe(400);
    }
    host.db.close();
  });
});
