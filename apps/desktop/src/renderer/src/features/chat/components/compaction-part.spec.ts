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

  // 宿主 buildOriginalPayload 写的是 { id, text }[]：这条钉住真实契约，
  // 别再让"只认字符串数组"的假设混过去（E7 真进程验收就是在这里红的）。
  it("renders original messages in the host payload shape", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({
        foldedCount: 2,
        summary: "摘要",
        original: [{ id: "m1", text: "第一轮" }, { id: "m2", text: "第二轮" }],
        originalTruncated: false,
        originalRedacted: false,
      }),
    }));
    expect(html).toContain("第一轮");
    expect(html).toContain("第二轮");
  });

  // 早期形态是纯文本数组：老库里的 part 还得能看
  it("still renders a legacy string array of originals", () => {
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
