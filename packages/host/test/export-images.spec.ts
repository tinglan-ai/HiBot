import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EXPORT_FORMAT_VERSION,
  EXPORT_MAX_IMAGE_BYTES,
  EXPORT_MAX_IMAGE_TOTAL_BYTES,
  type ExportBundle,
  type ExportMessage,
  type ExportMessagePart,
  type ImportResult,
} from "@hibot/protocol";
import { createBlobStore } from "../src/blobs.js";
import { collectImageIds, imageBudgetFor, selectExportImages } from "../src/export.js";
import { auth, makeHost } from "./helpers.js";

/**
 * 生图结果随导出包走（这一轮的账）。
 *
 * 之前包里只有附件片段里的引用（`/v1/blobs/<id>`），真正的 PNG 一个字节都不带：
 * 换台机器导入之后所有图都是裂的，而且界面上没有任何提示，用户以为图还在。这里守四件事：
 * 只带被引用的、超限就跳过并说清、导入必须校验哈希、同一份包导两次不出问题。
 */

/** 1×1 PNG（与 e2e 里那张一样）：测试**不真去生图**（一张图是真钱），图字节自己造 */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
/** 另一张 1×1 PNG：用来造"没被引用的孤儿 blob"和"哈希对不上" */
const OTHER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3VAAAAAElFTkSuQmCC",
  "base64",
);

const idOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** attachment 片段的 content：形状与 turn.ts 里写出来的那份一致 */
const imageRef = (id: string): string =>
  JSON.stringify({ kind: "image", url: `/v1/blobs/${id}`, alt: "画一只猫", width: 1, height: 1 });

/** 每条消息挂一个附件片段（同一条 id 传两次 = 两条消息引用同一张图） */
function seedImageMessages(host: ReturnType<typeof makeHost>, ids: readonly string[]): string {
  const session = host.sessions.create({ agentId: "default", title: "画图" });
  for (const id of ids) {
    const { message } = host.messages.append({ sessionId: session.id, role: "assistant" });
    host.messages.appendPart({ messageId: message.id, kind: "attachment", content: imageRef(id) });
  }
  return session.id;
}

/** 一条只带片段的消息（用来单测"哪些片段算图引用"） */
function messageWith(parts: Array<{ kind: string; content: string }>): ExportMessage {
  return {
    id: "m1",
    sessionId: "s1",
    role: "assistant",
    seq: 1,
    authorBotName: null,
    createdAt: 1,
    completedAt: null,
    parts: parts.map((part, index) => ({
      kind: part.kind as ExportMessagePart["kind"],
      ordinal: index + 1,
      content: part.content,
      createdAt: 1,
    })),
  };
}

/** 最小可导入的包：full 范围必须有 sessions / messages */
function bundleWith(images: unknown[] | undefined): Record<string, unknown> {
  return {
    meta: { formatVersion: EXPORT_FORMAT_VERSION, scope: "full", exportedAt: 1, appVersion: "0.1.0", counts: {} },
    providers: [],
    bots: [],
    ui: null,
    sessions: [],
    messages: [],
    ...(images === undefined ? {} : { images }),
  };
}

describe("导出：只带被消息引用到的图", () => {
  it("两条消息引用同一张图 → 包里只有一张；没人引用的 blob 不进包", async () => {
    const host = makeHost();
    const blobs = createBlobStore(join(host.dataDir, "blobs-images"));
    const used = blobs.put(PNG).id;
    // 孤儿 blob：磁盘上有，但没有任何消息引用它（会话被删过、或者生成失败留下的）
    const orphan = blobs.put(OTHER_PNG).id;
    seedImageMessages(host, [used, used]);

    const res = await host.app.request("/v1/export?scope=full", { headers: auth });
    expect(res.status).toBe(200);
    const bundle = (await res.json()) as ExportBundle;

    expect(bundle.images?.map((image) => image.id)).toEqual([used]);
    expect(Buffer.from(bundle.images?.[0]?.bytesBase64 ?? "", "base64").equals(PNG)).toBe(true);
    expect(bundle.meta.counts["images"]).toBe(1);
    // 垃圾不该跟着数据一起搬
    expect(JSON.stringify(bundle)).not.toContain(orphan);
    host.db.close();
  });

  it("片段里的引用只认 attachment + /v1/blobs/<64 位小写 hex>：坏 JSON、外链、正文都不算", () => {
    const id = idOf(PNG);
    const ids = collectImageIds([
      messageWith([
        // 正文里出现同样的字符串不是引用
        { kind: "text", content: `/v1/blobs/${id}` },
        { kind: "attachment", content: "{ 手改坏的 JSON" },
        { kind: "attachment", content: JSON.stringify({ url: "https://example.com/a.png" }) },
        { kind: "attachment", content: JSON.stringify({ url: `/v1/blobs/${id.toUpperCase()}` }) },
        { kind: "attachment", content: imageRef(id) },
      ]),
      // 同一张图被两条消息引用：只算一个
      messageWith([{ kind: "attachment", content: imageRef(id) }]),
    ]);
    expect(ids).toEqual([id]);
  });
});

describe("导出：上限是跳过，不是把包搞坏", () => {
  it("单张超过 8MB：跳过并在包里说清，引用它的消息片段一个字都不少", async () => {
    const host = makeHost();
    const blobs = createBlobStore(join(host.dataDir, "blobs-images"));
    // 上限是按**解码后**的字节判的：造一张比上限大 1 字节的"图"
    const huge = Buffer.concat([PNG, Buffer.alloc(EXPORT_MAX_IMAGE_BYTES)]);
    const hugeId = blobs.put(huge).id;
    seedImageMessages(host, [hugeId]);

    const res = await host.app.request("/v1/export?scope=full", { headers: auth });
    expect(res.status).toBe(200);
    const bundle = (await res.json()) as ExportBundle;

    expect(bundle.images).toBeUndefined();
    expect(bundle.meta.counts["images"]).toBe(0);
    // 张数与原因跟着包走：用户换台机器才知道"当时有一张没带走"
    expect((bundle.meta.notes ?? []).some((note) => note.includes("1 张图") && note.includes("8MB"))).toBe(true);
    // 图没了，消息和它的引用还在（裂图也比整条消息没了强）
    expect(bundle.messages?.[0]?.parts[0]?.content).toContain(hugeId);
    host.db.close();
  });

  it("包快满时按剩余空间折算：宁可少带图，也不能把整个导出顶成 400", () => {
    expect(imageBudgetFor(0)).toBe(0);
    expect(imageBudgetFor(-1)).toBe(0);
    // 包再空也不越过 40MB 的硬上限
    expect(imageBudgetFor(EXPORT_MAX_IMAGE_TOTAL_BYTES * 2)).toBe(EXPORT_MAX_IMAGE_TOTAL_BYTES);
    // 剩 4MB 空间 → 最多装 3MB 的图，base64 之后正好 4MB
    expect(imageBudgetFor(4 * 1024 * 1024)).toBe(3 * 1024 * 1024);
  });

  it("总量装不下：按消息顺序装得下的先进，超出的跳过", () => {
    const selection = selectExportImages(
      [
        { id: "a", bytes: 6 },
        { id: "b", bytes: 5 },
        { id: "c", bytes: 4 },
        { id: "d", bytes: EXPORT_MAX_IMAGE_BYTES + 1 },
      ],
      10,
    );
    // a(6) 进，b(5) 装不下，c(4) 刚好凑满 10
    expect(selection.take).toEqual(["a", "c"]);
    expect(selection.skipped).toEqual([
      { count: 1, reason: expect.stringContaining("单张") },
      { count: 1, reason: expect.stringContaining("装不下") },
    ]);
  });
});

describe("导入：逐张校验 sha256，坏一张只跳一张", () => {
  it("哈希对 → 落盘成 <id>.png，blobs.get(id) 拿得到同样的字节", async () => {
    const host = makeHost();
    const id = idOf(PNG);
    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundleWith([{ id, bytesBase64: PNG.toString("base64") }])),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    expect(result.images).toEqual({ imported: 1, skipped: 0 });

    const blobs = createBlobStore(join(host.dataDir, "blobs-images"));
    expect(Buffer.from(blobs.get(id) ?? []).equals(PNG)).toBe(true);
    expect(readdirSync(join(host.dataDir, "blobs-images"))).toEqual([`${id}.png`]);
    host.db.close();
  });

  it("哈希不符 → 跳过并说明原因，一个字节都没写", async () => {
    const host = makeHost();
    const claimed = idOf(OTHER_PNG);
    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      // 声称是 OTHER_PNG，塞进来的却是 PNG：内容寻址的前提就是这一句校验
      body: JSON.stringify(bundleWith([{ id: claimed, bytesBase64: PNG.toString("base64") }])),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;

    expect(result.images).toEqual({ imported: 0, skipped: 1 });
    expect(result.skipped).toEqual([
      expect.objectContaining({ table: "images", count: 1, reason: expect.stringContaining("对不上") }),
    ]);
    expect(existsSync(join(host.dataDir, "blobs-images", `${claimed}.png`))).toBe(false);
    host.db.close();
  });

  it("坏 base64 → 只跳过那一张，好的一张照进", async () => {
    const host = makeHost();
    const good = idOf(PNG);
    const bad = idOf(OTHER_PNG);
    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(
        bundleWith([
          { id: good, bytesBase64: PNG.toString("base64") },
          { id: bad, bytesBase64: "这根本不是 base64 !!!" },
        ]),
      ),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;

    expect(result.images).toEqual({ imported: 1, skipped: 1 });
    expect(result.skipped).toEqual([
      expect.objectContaining({ table: "images", count: 1, reason: expect.stringContaining("base64") }),
    ]);
    expect(Buffer.from(createBlobStore(join(host.dataDir, "blobs-images")).get(good) ?? []).equals(PNG)).toBe(true);
    expect(existsSync(join(host.dataDir, "blobs-images", `${bad}.png`))).toBe(false);
    host.db.close();
  });

  it("超过单张上限 → 跳过（不写半张图）", async () => {
    const host = makeHost();
    const huge = Buffer.concat([PNG, Buffer.alloc(EXPORT_MAX_IMAGE_BYTES)]);
    const id = idOf(huge);
    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundleWith([{ id, bytesBase64: huge.toString("base64") }])),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    expect(result.images).toEqual({ imported: 0, skipped: 1 });
    expect(result.skipped).toEqual([
      expect.objectContaining({ table: "images", count: 1, reason: expect.stringContaining("8MB") }),
    ]);
    expect(existsSync(join(host.dataDir, "blobs-images", `${id}.png`))).toBe(false);
    host.db.close();
  });

  it("本地已经有这张图：跳过、不覆盖（同图不重复写）", async () => {
    const host = makeHost();
    const id = idOf(PNG);
    const path = join(host.dataDir, "blobs-images", `${id}.png`);
    // 目录里先躺着一个同名的、内容其实已经被改坏的文件
    mkdirSync(join(host.dataDir, "blobs-images"), { recursive: true });
    writeFileSync(path, "前面的进程留下的");
    expect(existsSync(path)).toBe(true);

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundleWith([{ id, bytesBase64: PNG.toString("base64") }])),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    expect(result.images).toEqual({ imported: 0, skipped: 1 });
    expect(result.skipped).toEqual([
      expect.objectContaining({ table: "images", reason: expect.stringContaining("已经") }),
    ]);
    // 不覆盖：导入只合并，不动本地已有的文件
    expect(readdirSync(join(host.dataDir, "blobs-images"))).toEqual([`${id}.png`]);
    host.db.close();
  });

  it("同一份包导两次：图片不重复、也不报错", async () => {
    const host = makeHost();
    const id = idOf(PNG);
    const body = JSON.stringify(bundleWith([{ id, bytesBase64: PNG.toString("base64") }]));

    const first = (await (
      await host.app.request("/v1/import", { method: "POST", headers: auth, body })
    ).json()) as ImportResult;
    expect(first.images).toEqual({ imported: 1, skipped: 0 });

    const second = (await (
      await host.app.request("/v1/import", { method: "POST", headers: auth, body })
    ).json()) as ImportResult;
    expect(second.images).toEqual({ imported: 0, skipped: 1 });
    expect(readdirSync(join(host.dataDir, "blobs-images"))).toEqual([`${id}.png`]);
    host.db.close();
  });

  it("老包（没有 images 这一项）：按空处理，导入照常成功", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundleWith(undefined)),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    expect(result.images).toEqual({ imported: 0, skipped: 0 });
    expect(result.skipped).toEqual([]);
    host.db.close();
  });
});

describe("换台机器：导出再导入，图还是那张图", () => {
  it("图片进入另一台机器的 blobs-images，/v1/blobs/<id> 拿得到同样的字节", async () => {
    const source = makeHost();
    const blobs = createBlobStore(join(source.dataDir, "blobs-images"));
    const id = blobs.put(PNG).id;
    seedImageMessages(source, [id]);
    const exported = await (await source.app.request("/v1/export?scope=full", { headers: auth })).text();

    const target = makeHost();
    // dataDir 不同 = 另一台机器：这台上一开始什么都没
    expect(existsSync(join(target.dataDir, "blobs-images", `${id}.png`))).toBe(false);

    const res = await target.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: exported,
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    expect(result.images).toEqual({ imported: 1, skipped: 0 });
    // 消息引用的是 /v1/blobs/<id>，所以文件必须落在同一个 id 下，否则照样是裂图
    expect(Buffer.from(createBlobStore(join(target.dataDir, "blobs-images")).get(id) ?? []).equals(PNG)).toBe(true);

    const served = await target.app.request(`/v1/blobs/${id}`);
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);

    source.db.close();
    target.db.close();
  });
});
