import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AvatarValidationError, createAvatarStore } from "../src/avatars.js";
import { auth, makeHost } from "./helpers.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 造一个"只有 PNG 签名和 IHDR"的最小字节串。
 *
 * 宿主只验签名与宽高，不解码像素；测试要的正是这条校验边界，
 * 用真图片反而把测试拖进图像库依赖。
 */
function pngBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  PNG_SIGNATURE.copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8; // bit depth
  bytes[25] = 6; // color type: RGBA
  return bytes;
}

function dataUrl(width: number, height: number): string {
  return `data:image/png;base64,${pngBytes(width, height).toString("base64")}`;
}

function validInput() {
  return { s32: dataUrl(32, 32), s64: dataUrl(64, 64), s128: dataUrl(128, 128) };
}

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "hibot-avatars-"));
  return createAvatarStore(dir);
}

describe("头像 blob 存储", () => {
  it("put 之后三个尺寸都能按 id 取回，字节与上传时一致", () => {
    const store = tempStore();
    const input = validInput();
    const { id } = store.put(input);

    expect(id).toMatch(/^[a-f0-9]{64}$/);
    for (const size of [32, 64, 128] as const) {
      const got = store.get(id, size);
      expect(got?.contentType).toBe("image/png");
      const encoded = size === 32 ? input.s32 : size === 64 ? input.s64 : input.s128;
      const expected = Buffer.from(encoded.slice(encoded.indexOf(",") + 1), "base64");
      expect(Buffer.from(got?.bytes ?? []).equals(expected)).toBe(true);
    }
  });

  it("宽高不符的 PNG 被拒绝：声明 32 实际 64 这种伪造过不去", () => {
    const store = tempStore();
    expect(() => store.put({ ...validInput(), s32: dataUrl(64, 64) })).toThrow(AvatarValidationError);
    expect(() => store.put({ ...validInput(), s128: dataUrl(128, 64) })).toThrow(/128/);
  });

  it("非 PNG dataURL 被拒绝", () => {
    const store = tempStore();
    expect(() =>
      store.put({ ...validInput(), s32: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" }),
    ).toThrow(AvatarValidationError);
    expect(() => store.put({ ...validInput(), s64: "data:image/png;base64,不是base64" })).toThrow(
      AvatarValidationError,
    );
  });

  it("id 路径穿越或尺寸不在三档时返回 null，不碰目录外文件", () => {
    const store = tempStore();
    const { id } = store.put(validInput());
    expect(store.get("../../evil", 64)).toBeNull();
    expect(store.get("..\\..\\evil", 64)).toBeNull();
    expect(store.get("a".repeat(64), 64)).toBeNull();
    expect(store.get(id, 48)).toBeNull();
  });
});

describe("头像接口", () => {
  it("上传要鉴权、成功回 201 与 id；读图免鉴权且带一年缓存", async () => {
    const host = makeHost();
    const input = validInput();

    const denied = await host.app.request("/v1/avatars", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    expect(denied.status).toBe(401);

    const created = await host.app.request("/v1/avatars", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(input),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(id).toMatch(/^[a-f0-9]{64}$/);

    // 不带 Authorization：<img src> 就是这个请求形状
    const image = await host.app.request(`/v1/avatars/${id}?size=64`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await image.arrayBuffer()).equals(pngBytes(64, 64))).toBe(true);
    host.db.close();
  });

  it("传错格式或伪造尺寸回 400，找不到的头像回 404", async () => {
    const host = makeHost();
    const bad = await host.app.request("/v1/avatars", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ s32: "nope", s64: "nope", s128: "nope" }),
    });
    expect(bad.status).toBe(400);

    const forged = await host.app.request("/v1/avatars", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ...validInput(), s64: dataUrl(128, 128) }),
    });
    expect(forged.status).toBe(400);

    const missing = await host.app.request("/v1/avatars/" + "f".repeat(64) + "?size=32");
    expect(missing.status).toBe(404);
    const badSize = await host.app.request(`/v1/avatars/${"f".repeat(64)}?size=99`);
    expect(badSize.status).toBe(404);
    host.db.close();
  });
});
