import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auth, createSession, makeHost } from "./helpers.js";

/**
 * 「已生成的图片」占用与清理（设置 → 生图 里那两行）。
 *
 * 这里**不真生成图**（一张图是真钱）：直接往 blob 目录里放文件，再造一条引用它的消息。
 * 判定本身（谁被引用）在 image-refs.spec.ts 里逐条测过，这条只验路由接线。
 */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHome(): { dataDir: string; blobs: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "hibot-image-storage-"));
  dirs.push(dataDir);
  const blobs = join(dataDir, "blobs-images");
  mkdirSync(blobs, { recursive: true });
  return { dataDir, blobs };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("x")]);

/** 落一张"两小时前"的图，返回它的 id（prune 有一小时宽限期，测试里不能等） */
function seedImage(blobs: string, id: string): void {
  const path = join(blobs, id + ".png");
  writeFileSync(path, PNG);
  const past = Date.now() - 2 * 60 * 60 * 1000;
  utimesSync(path, past / 1000, past / 1000);
}

const id = (ch: string): string => ch.repeat(64);

describe("图片存储", () => {
  it("storage 报张数与字节；prune 只删没被引用的那张", async () => {
    const { dataDir, blobs } = tempHome();
    const { app, messages, db } = makeHost({ dataDir });
    try {
      const sessionId = await createSession(app);
      const msg = messages.append({ sessionId, role: "assistant" }).message;
      messages.appendPart({
        messageId: msg.id,
        kind: "attachment",
        content: JSON.stringify({ kind: "image", url: "/v1/blobs/" + id("a") }),
      });
      seedImage(blobs, id("a")); // 被引用
      seedImage(blobs, id("b")); // 孤儿

      const storage = await app.request("/v1/images/storage", { headers: auth });
      expect(storage.status).toBe(200);
      expect(await storage.json()).toEqual({ count: 2, bytes: PNG.length * 2 });

      const pruned = await app.request("/v1/images/prune", { method: "POST", headers: auth });
      expect(pruned.status).toBe(200);
      expect(await pruned.json()).toEqual({ deleted: 1, freedBytes: PNG.length });

      const after = await app.request("/v1/images/storage", { headers: auth });
      expect(await after.json()).toEqual({ count: 1, bytes: PNG.length });

      // 被引用的那张必须还在：接口还是能取到
      const blob = await app.request("/v1/blobs/" + id("a"));
      expect(blob.status).toBe(200);
      const gone = await app.request("/v1/blobs/" + id("b"));
      expect(gone.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("这两个接口要鉴权（和其余 /v1 一样）", async () => {
    const { dataDir } = tempHome();
    const { app, db } = makeHost({ dataDir });
    try {
      expect((await app.request("/v1/images/storage")).status).toBe(401);
      expect((await app.request("/v1/images/prune", { method: "POST" })).status).toBe(401);
    } finally {
      db.close();
    }
  });
});
