import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createBlobStore } from "../src/blobs.js";
import { makeHost } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-blobs-"));
  dirs.push(dir);
  return dir;
}

/** 一张只有 PNG 签名的假图：blob 不解析像素，只按内容寻址 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("blob-body")]);

describe("内容寻址 blob", () => {
  it("id 就是内容的 sha256，取回来字节一致", () => {
    const store = createBlobStore(tempDir());
    const { id } = store.put(PNG);
    expect(id).toBe(createHash("sha256").update(PNG).digest("hex"));
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.from(store.get(id) ?? []).equals(PNG)).toBe(true);
  });

  it("同一张图只落一份文件", () => {
    const dir = tempDir();
    const store = createBlobStore(dir);
    const first = store.put(PNG);
    const second = store.put(Buffer.from(PNG));
    expect(second.id).toBe(first.id);
    expect(readdirSync(dir)).toEqual([first.id + ".png"]);
  });

  it("目录不存在时 put 自己建（不在构造期建：数据目录只读也不该拖垮启动）", () => {
    const dir = join(tempDir(), "nested", "blobs-images");
    const store = createBlobStore(dir);
    expect(store.put(PNG).id).toMatch(/^[a-f0-9]{64}$/);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("路径穿越一律 null：../、反斜杠、大写 hex、短 hex、空串", () => {
    const dir = tempDir();
    const store = createBlobStore(dir);
    const { id } = store.put(PNG);
    // 目录外放一个同名文件：如果校验被绕过，就会把它读出来
    writeFileSync(join(tempDir(), "outside.png"), "不该被读到", "utf8");

    for (const bad of [
      "../outside",
      "..\\outside",
      "../../etc/passwd",
      "AAAA" + id.slice(4),
      id.toUpperCase(),
      id.slice(0, 63),
      id + "0",
      "",
      "x",
    ]) {
      expect(store.get(bad), bad).toBeNull();
    }
    // 合法的那个仍然读得到（防止上面的用例其实是"全都读不到"）
    expect(store.get(id)).not.toBeNull();
  });
});

describe("GET /v1/blobs/:id", () => {
  it("命中：200 + image/png + 一年 immutable，而且**不需要令牌**", async () => {
    const host = makeHost();
    const { id } = createBlobStore(join(host.dataDir, "blobs-images")).put(PNG);

    const res = await host.app.request("/v1/blobs/" + id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    // 内容寻址：同一个 id 的内容永远不会变，浏览器可以放心缓存一年
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    host.db.close();
  });

  it("没这张图：404（不是 401，也不是 500）", async () => {
    const host = makeHost();
    const { id } = createBlobStore(join(host.dataDir, "blobs-images")).put(PNG);
    // 64 位 hex 但内容不存在
    const missing = "0".repeat(64);
    expect(missing).not.toBe(id);
    const res = await host.app.request("/v1/blobs/" + missing);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code?: string }).code).toBe("NOT_FOUND");
    host.db.close();
  });

  it("穿越写法打进来也只是 404：不会读到工作区或数据目录里的别的文件", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/blobs/..%2f..%2fconfig.json");
    expect(res.status).toBe(404);
    host.db.close();
  });
});

/** 造一个"很久以前落的"文件：prune 有一小时宽限期，测试里不能等 */
function seedImage(dir: string, bytes: Buffer, ageMs: number): string {
  const store = createBlobStore(dir);
  const { id } = store.put(bytes);
  const path = join(dir, id + ".png");
  const past = Date.now() - ageMs;
  utimesSync(path, past / 1000, past / 1000);
  return id;
}

describe("磁盘占用与清理", () => {

  it("stats 只数 <64hex>.png：.tmp 残片与别的文件不算", () => {
    const dir = tempDir();
    seedImage(dir, PNG, 0);
    writeFileSync(join(dir, "leftover.tmp"), "x");
    writeFileSync(join(dir, "not-a-blob.png"), "x");

    const stats = createBlobStore(dir).stats();
    expect(stats.count).toBe(1);
    expect(stats.bytes).toBe(PNG.length);
  });

  it("目录还不存在时 stats 是 0，不抛", () => {
    expect(createBlobStore(tempDir()).stats()).toEqual({ count: 0, bytes: 0 });
  });

  it("prune 只删没被引用、且过了宽限期的图", () => {
    const dir = tempDir();
    const referenced = seedImage(dir, Buffer.concat([PNG, Buffer.from("1")]), 2 * 60 * 60 * 1000);
    const orphanOld = seedImage(dir, Buffer.concat([PNG, Buffer.from("2")]), 2 * 60 * 60 * 1000);
    const orphanYoung = seedImage(dir, Buffer.concat([PNG, Buffer.from("3")]), 1000); // 刚落盘

    const result = createBlobStore(dir).prune(new Set([referenced]));
    expect(result.deleted).toBe(1);
    expect(result.freedBytes).toBeGreaterThan(0);
    const left = readdirSync(dir).toSorted();
    expect(left).toContain(referenced + ".png");
    expect(left).toContain(orphanYoung + ".png");
    expect(left).not.toContain(orphanOld + ".png");
  });

  it("再清一次是幂等的：没有可删的就回 0", () => {
    const dir = tempDir();
    seedImage(dir, PNG, 2 * 60 * 60 * 1000);
    const store = createBlobStore(dir);
    expect(store.prune(new Set()).deleted).toBe(1);
    expect(store.prune(new Set())).toEqual({ deleted: 0, freedBytes: 0 });
  });
});
