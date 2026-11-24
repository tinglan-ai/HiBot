import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageView } from "../../../lib/client.js";
import { MessageRow } from "./message-row.js";

/**
 * 被最大长度截断的那一行灰字。
 *
 * 组件测试环境没有 DOM（不引 jsdom），所以用服务端渲染验证静态结构；
 * "截断标记从 message.completed 进到状态里"由 state/chat 的 reducer 覆盖。
 */

const message = (truncated?: boolean): MessageView => ({
  id: "m-1",
  sessionId: "s-1",
  role: "assistant",
  authorAgentId: "a-1",
  delegation: null,
  createdAt: 1_753_000_000_000,
  parts: [{ id: "p-1", kind: "text", content: "counter.txt 原来是" }],
  ...(truncated === undefined ? {} : { truncated }),
});

const render = (view: MessageView): string =>
  renderToStaticMarkup(
    createElement(MessageRow, {
      message: view,
      streaming: false,
      botName: "HiBot",
      author: null,
      posInSet: 1,
      setSize: 1,
      prev: null,
    }),
  );

describe("截断提示", () => {
  it("truncated 标记在：正文下方出现一行灰字提示", () => {
    const html = render(message(true));
    expect(html).toContain('data-testid="msg-truncated"');
    expect(html).toContain("这条回复被模型的最大长度截断了，可以让它接着写。");
    // 不是错误条：不该长成红字 alert，也不该抢读屏的中断通道
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('role="status"');
  });

  it("没有被截断：一个字都不出现（不能给正常回复也加一句没写完）", () => {
    const html = render(message());
    expect(html).not.toContain('data-testid="msg-truncated"');
    expect(html).not.toContain("截断");
  });
});
