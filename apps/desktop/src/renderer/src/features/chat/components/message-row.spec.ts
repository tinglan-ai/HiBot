import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageView, PartView } from "../../../lib/client.js";
import { AttachmentUnavailable, MessageRow } from "./message-row.js";

/**
 * 对话流里的图片附件（M4 生图）。
 *
 * 这个仓库没有 jsdom：组件测试就是直接调组件函数，把元素树静态渲染成 HTML 再读。
 * 够验三件事——图有没有出来、src 是不是拼上了宿主 origin、认不出的片段有没有退化成纯文本。
 *
 * window 要先补上：图地址由 lib/client.ts 的 blobUrl 拼 origin，与 avatarUrl 同一个取法
 * （preload 注入的 window.hibot）。这里只补渲染真正用到的那一个字段，不为单测引 jsdom。
 */
const globals = globalThis as unknown as { window?: unknown };
globals.window = { hibot: { origin: "http://127.0.0.1:4321", token: "t", platform: "win32" } };

/** 一个形状合法的 blob 路径：64 位 sha256 十六进制 */
const BLOB = `/v1/blobs/${"a".repeat(64)}`;

const attachment = (content: string): PartView => ({ id: "p-att", kind: "attachment", content });

const textPart = (content: string): PartView => ({ id: "p-text", kind: "text", content });

function message(parts: PartView[]): MessageView {
  return {
    id: "m1",
    sessionId: "s1",
    role: "assistant",
    authorAgentId: null,
    delegation: null,
    // 固定时刻：日期分隔的文案与"今天/昨天"无关，这里不验它
    createdAt: Date.UTC(2026, 10, 24, 13, 45),
    parts,
  };
}

function render(parts: PartView[]): string {
  return renderToStaticMarkup(
    createElement(MessageRow, {
      message: message(parts),
      streaming: false,
      botName: "HiBot",
      author: null,
      posInSet: 1,
      setSize: 1,
    }),
  );
}

describe("流式光标", () => {
  it("流式中存在稳定标记，settled 后消失", () => {
    const streaming = renderToStaticMarkup(createElement(MessageRow, {
      message: message([textPart("回复中")]),
      streaming: true,
      botName: "HiBot",
      author: null,
      posInSet: 1,
      setSize: 1,
    }));
    const settled = renderToStaticMarkup(createElement(MessageRow, {
      message: message([textPart("回复完成")]),
      streaming: false,
      botName: "HiBot",
      author: null,
      posInSet: 1,
      setSize: 1,
    }));
    expect(streaming).toContain('data-testid="streaming-caret"');
    expect(settled).not.toContain('data-testid="streaming-caret"');
  });
});

describe("消息里的图片附件", () => {
  it("合法片段渲染成 img：src = 宿主 origin + 相对路径，alt 用宿主给的提示词", () => {
    const content = JSON.stringify({ kind: "image", url: BLOB, alt: "一只在窗台上晒太阳的橘猫" });
    const html = render([attachment(content)]);

    expect(html).toContain("<img");
    expect(html).toContain(`src="http://127.0.0.1:4321${BLOB}"`);
    expect(html).toContain('alt="一只在窗台上晒太阳的橘猫"');
    // 长会话里滚上来的历史图不该在首屏一起下载
    // 不加 lazy：虚拟滚动已经把屏幕外的行挡掉了，而 lazy 依赖 IntersectionObserver
    // 的触发（无头/不绘制的环境里不来），图就永远不加载
    expect(html).not.toContain("loading=");
    // 认得出的图不该再露出一段 JSON
    expect(html).not.toContain("msg-attachment-text");
  });

  it("没有 alt 时用一句固定说明兜底：alt 空着读屏会直接跳过这张图", () => {
    const html = render([attachment(JSON.stringify({ kind: "image", url: BLOB }))]);

    expect(html).toContain("<img");
    expect(html).toContain('alt="Bot 生成的图片"');
  });

  it("坏 JSON：不出 img、不抛，原文按纯文本摆出来", () => {
    let html = "";
    expect(() => {
      html = render([attachment("{\"kind\":\"image\", url:")]);
    }).not.toThrow();

    expect(html).not.toContain("<img");
    expect(html).toContain('data-testid="msg-attachment-text"');
  });

  it("空 content：不出 img、不抛", () => {
    let html = "";
    expect(() => {
      html = render([attachment("")]);
    }).not.toThrow();

    expect(html).not.toContain("<img");
  });

  it("kind 不是 image（别的附件类型）：不出 img，退回纯文本", () => {
    const html = render([attachment(JSON.stringify({ kind: "file", url: BLOB, name: "报告.pdf" }))]);

    expect(html).not.toContain("<img");
    expect(html).toContain('data-testid="msg-attachment-text"');
    expect(html).toContain("报告.pdf");
  });

  it("url 不是 /v1/blobs/ 前缀（外链、file:）：不出 img —— 拼 origin 只拼接我们自己发的东西", () => {
    const html = render([attachment(JSON.stringify({ kind: "image", url: "https://evil.example/a.png" }))]);

    expect(html).not.toContain("<img");
    expect(html).toContain('data-testid="msg-attachment-text"');
  });

  it("有 path 时给「复制路径」，没有 path 时不给按钮：不猜一个用户找不到的位置", () => {
    const withPath = render([
      attachment(JSON.stringify({ kind: "image", url: BLOB, path: "D:\\work\\hibot\\out\\cat.png" })),
    ]);
    expect(withPath).toContain('data-testid="msg-attachment-copy"');
    expect(withPath).toContain("复制路径");

    const withoutPath = render([attachment(JSON.stringify({ kind: "image", url: BLOB }))]);
    expect(withoutPath).not.toContain('data-testid="msg-attachment-copy"');
  });

  it("带宽高时 <img> 上也带：浏览器才能在解码前留好那一行，虚拟滚动不跳", () => {
    const html = render([attachment(JSON.stringify({ kind: "image", url: BLOB, width: 1024, height: 768 }))]);

    expect(html).toContain("<img");
    expect(html).toContain('width="1024"');
    expect(html).toContain('height="768"');
  });

  it("没有宽高就不带这两个属性（旧数据、或者宿主没读出 IHDR）", () => {
    const html = render([attachment(JSON.stringify({ kind: "image", url: BLOB }))]);

    expect(html).toContain("<img");
    expect(html).not.toContain("width=");
    expect(html).not.toContain("height=");
  });

  it("宽高不是正整数、或者只给一个：当没有，不给一个假的框", () => {
    const cases: Array<Record<string, unknown>> = [
      { width: 0, height: 1024 },
      { width: -1024, height: 1024 },
      { width: 1024.5, height: 768.5 },
      { width: "1024", height: "768" },
      { width: 1024 },
    ];
    for (const dims of cases) {
      const html = render([attachment(JSON.stringify({ kind: "image", url: BLOB, ...dims }))]);
      expect(html, JSON.stringify(dims)).toContain("<img");
      expect(html, JSON.stringify(dims)).not.toContain("width=");
      expect(html, JSON.stringify(dims)).not.toContain("height=");
    }
  });

  it("文字与图共存时两样都在：一张图不该顶掉同一段正文", () => {
    const html = render([
      textPart("画好了："),
      attachment(JSON.stringify({ kind: "image", url: BLOB, alt: "夜里的城市" })),
    ]);

    expect(html).toContain("画好了：");
    expect(html).toContain("<img");
  });
});
describe("图取不到时的样子", () => {
  it("说清「已经不在了」，而不是留一个碎图标", () => {
    // <img onError> 那条路静态渲染走不到（没有加载过程），所以直接渲染那个兜底组件，
    // 至少把"用户看到的那句话"钉住
    const html = renderToStaticMarkup(createElement(AttachmentUnavailable, { alt: "夜里的城市" }));
    expect(html).toContain('data-testid="msg-attachment-missing"');
    expect(html).toContain("这张图已经不在了");
    // 读屏要念出它画的是什么：role=img + aria-label 用原始的 alt
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="夜里的城市"');
  });
});
