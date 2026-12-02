import { describe, expect, it } from "vitest";
import { fuseRRF } from "../src/retrieval.js";

describe("fuseRRF", () => {
  it("两路相加并按融合分数稳定排序，key 不重复", () => {
    const hits = fuseRRF([{ key: "a" }, { key: "b" }], [{ key: "b" }, { key: "c" }]);
    expect(hits.map((hit) => hit.key)).toEqual(["b", "a", "c"]);
    expect(hits[0]?.score).toBeCloseTo(0.6 / 62 + 0.4 / 61);
  });
  it("单路命中正常返回", () => {
    expect(fuseRRF([], [{ key: "a" }, { key: "b" }]).map((hit) => hit.key)).toEqual(["a", "b"]);
    expect(fuseRRF([{ key: "a" }], []).map((hit) => hit.key)).toEqual(["a"]);
  });
  it("分数相同按 key 稳定排序", () => {
    expect(fuseRRF([{ key: "a" }], [{ key: "b" }]).map((hit) => hit.key)).toEqual(["a", "b"]);
  });
  it("支持精确优先权重", () => {
    const hits = fuseRRF([{ key: "near" }], [{ key: "exact" }], { wSemantic: 0.2, wKeyword: 0.8 });
    expect(hits[0]?.key).toBe("exact");
  });
});
