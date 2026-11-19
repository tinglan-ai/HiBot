import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { formatException, loadSourceMapFor, symbolizeStack } from "./renderer-stack.js";

/**
 * 这条路径只有在"渲染器真的崩了"的时候才会跑，靠人手试等于永远没试过。
 * 用一个**真的 .map 文件**（v3，一行两条映射）+ Node 自带的 SourceMap 走完整条链路：
 * 读盘 → 解析 → findOrigin → 改写堆栈文本。
 *
 * mappings 用 "AAAA;AACA"：
 *   第一段 AAAA = 生成行 0/列 0 → sources[0] 第 0 行第 0 列；
 *   第二段 AACA = 生成行 1/列 0 → 源码行 +1（仍是列 0）。
 * 这不是手写解码器，是 Source Map v3 里最短的一个合法片段。
 */
function makeMapFile(dir: string): string {
  const script = join(dir, "index-abc.js");
  const map = {
    version: 3,
    file: "index-abc.js",
    sources: ["../src/App.tsx"],
    names: [],
    mappings: "AAAA;AACA",
  };
  writeFileSync(script, "console.error(1);\nconsole.error(2);", "utf8");
  writeFileSync(script + ".map", JSON.stringify(map), "utf8");
  return script;
}

describe("渲染进程堆栈符号化", () => {
  it("把压缩位置还原成源码位置（真的 .map + 真的 SourceMap）", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-map-"));
    try {
      const script = makeMapFile(dir);
      const url = pathToFileURL(script).href;
      // 第 2 行第 1 列（1-indexed）→ mappings 里第二个映射 → 源码第 2 行
      const text = "Error: boom\n    at App (" + url + ":2:1)";
      const out = symbolizeStack(text);
      expect(out).toContain("源 ../src/App.tsx:2:1");
      // 原帧必须留着：map 与产物版本对不上时要靠它排除
      expect(out).toContain(url + ":2:1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有 .map 时原样返回，不抛", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-map-"));
    try {
      const script = join(dir, "index-nomap.js");
      writeFileSync(script, "x", "utf8");
      const url = pathToFileURL(script).href;
      const text = "Error: boom\n    at " + url + ":3:7";
      expect(symbolizeStack(text)).toBe(text);
      expect(loadSourceMapFor(script)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("把 CDP 的 callFrames 拼成 1 基行列的堆栈，再符号化", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-map-"));
    try {
      const script = makeMapFile(dir);
      const url = pathToFileURL(script).href;
      const text = formatException({
        text: "Uncaught",
        exception: { description: "Error: boom" },
        stackTrace: { callFrames: [{ url, lineNumber: 1, columnNumber: 0, functionName: "App" }] },
      });
      // CDP 的 0 基行列 → 堆栈的 1 基
      expect(text).toContain("at App (" + url + ":2:1)");
      expect(symbolizeStack(text)).toContain("源 ../src/App.tsx:2:1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("V8 已经给了完整堆栈时不再拼 callFrames", () => {
    const text = formatException({
      exception: { description: "Error: boom\n    at App (x.js:1:2)" },
      stackTrace: { callFrames: [{ url: "y.js", lineNumber: 0, columnNumber: 0 }] },
    });
    expect(text).toBe("Error: boom\n    at App (x.js:1:2)");
  });

  it("非 file:// 帧（blob/eval）不动", () => {
    const text = "Error: boom\n    at blob:file:///x/abc:1:2\n    at eval (eval at y:1:1)";
    expect(symbolizeStack(text, () => ({ findOrigin: () => ({}) }))).toBe(text);
  });
});
