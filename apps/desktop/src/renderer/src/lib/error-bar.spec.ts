import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ErrorBar } from "../features/chat/components/error-bar.js";

const noop = (): void => {};

describe("内联错误条组件", () => {
  it("显示原因、重试与关闭；重试中禁用按钮", () => {
    const html = renderToStaticMarkup(
      createElement(ErrorBar, {
        onOpenUsage: () => undefined,
        error: "网关返回 500",
        retryLabel: "重新生成",
        retrying: false,
        onRetry: noop,
        onClose: noop,
      }),
    );
    expect(html).toContain("网关返回 500");
    expect(html).toContain("重新生成");
    expect(html).toContain("关闭");
    expect(html).not.toContain("重试中…");
  });

  it("重试中按钮禁用，防止连点", () => {
    const html = renderToStaticMarkup(
      createElement(ErrorBar, {
        onOpenUsage: () => undefined,
        error: "连接失败",
        retryLabel: "重试",
        retrying: true,
        onRetry: noop,
        onClose: noop,
      }),
    );
    expect(html).toContain("重试中…");
    expect(html).toContain('data-testid="error-retry"');
    // React 把布尔属性渲染成 disabled=""；有它浏览器就不会再触发第二次点击
    expect(html).toContain('disabled=""');
  });

  it("没有可重试动作时只显示原因与关闭", () => {
    const html = renderToStaticMarkup(
      createElement(ErrorBar, {
        onOpenUsage: () => undefined,
        error: "读取历史失败",
        retryLabel: null,
        retrying: false,
        onRetry: noop,
        onClose: noop,
      }),
    );
    expect(html).not.toContain("error-retry");
    expect(html).toContain("关闭");
  });
});
