import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompactionPart } from "./compaction-part.js";

describe("CompactionPart", () => {
  it("renders the collapsed count and a copyable summary fallback", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({ foldedCount: 48, summary: "第一轮说过的事" }),
    }));
    expect(html).toContain("更早的 48 条已折叠");
    expect(html).toContain("第一轮说过的事");
    expect(html).toContain("复制");
    expect(html).toContain("原始消息尚未随压缩记录提供");
  });

  it("renders original messages when the payload includes them", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({ foldedCount: 2, summary: "摘要", original: ["第一轮", "第二轮"] }),
    }));
    expect(html).toContain("第一轮");
    expect(html).toContain("第二轮");
  });

  it("degrades malformed content to readable plain text", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, { content: "旧摘要" }));
    expect(html).toContain("旧摘要");
    expect(html).toContain("更早的 0 条已折叠");
  });
});
