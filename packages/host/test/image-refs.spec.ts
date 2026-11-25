import { describe, expect, it } from "vitest";
import { referencedBlobIds } from "../src/image-refs.js";

/**
 * 清理图片前先算"还引用着谁"。判错的代价是用户历史里的图变成裂的，
 * 所以这里把能想到的畸形输入都摆一遍。
 */
const id = (ch: string): string => ch.repeat(64);
const attachment = (url: string): string => JSON.stringify({ kind: "image", url });

describe("referencedBlobIds", () => {
  it("认 /v1/blobs/<64 位小写 hex>，别的都不算", () => {
    const ids = referencedBlobIds([
      attachment("/v1/blobs/" + id("a")),
      attachment("/v1/blobs/" + id("A")), // 大写 hex：blob 存的是小写，这条指向的本就不存在
      attachment("/v1/blobs/abc"), // 短了
      attachment("https://别的站/x.png"),
      attachment("/v1/blobs/" + id("b") + "?x=1"), // 带查询串就不是那个精确形状
    ]);
    expect([...ids]).toEqual([id("a")]);
  });

  it("kind 不是 image 的片段不算（同一个 url 长得对也不算）", () => {
    const ids = referencedBlobIds([JSON.stringify({ kind: "file", url: "/v1/blobs/" + id("c") })]);
    expect(ids.size).toBe(0);
  });

  it("坏 JSON / 非对象 / 缺字段一律跳过，不抛", () => {
    const ids = referencedBlobIds([
      "{半截",
      "null",
      "[]",
      "123",
      JSON.stringify({ kind: "image" }),
      JSON.stringify({ url: "/v1/blobs/" + id("d") }),
    ]);
    expect(ids.size).toBe(0);
  });

  it("同一条引用出现两次只算一个", () => {
    const ids = referencedBlobIds([attachment("/v1/blobs/" + id("e")), attachment("/v1/blobs/" + id("e"))]);
    expect(ids.size).toBe(1);
  });
});
