import { describe, expect, it } from "vitest";
import { contrastRatio } from "./contrast.js";
import { highlightCode } from "./code-highlight.js";

describe("按需代码高亮", () => {
  it("将常见代码切成有语义的 token，拼回后不丢字符", () => {
    const code = 'const answer = 42; // ok';
    const tokens = highlightCode(code, "ts");
    expect(tokens.map((token) => token.value).join("")).toBe(code);
    expect(tokens).toContainEqual({ kind: "keyword", value: "const" });
    expect(tokens).toContainEqual({ kind: "number", value: "42" });
    expect(tokens).toContainEqual({ kind: "comment", value: "// ok" });
  });

  it("未知语言保持纯文本，不改变代码", () => {
    expect(highlightCode("some <raw> text", "unknown")).toEqual([{ kind: "plain", value: "some <raw> text" }]);
  });

  it("亮暗主题的语法色满足正文对比度", () => {
    expect(contrastRatio("#6e56cf", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#1d7a45", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#b6a6ff", "#1e1815")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#73d99d", "#1e1815")).toBeGreaterThanOrEqual(4.5);
  });
});
