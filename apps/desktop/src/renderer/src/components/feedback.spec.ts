import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DelayedSkeleton, EmptyState, ErrorState, Skeleton } from "./feedback.js";

/**
 * 三个反馈组件的行为。
 *
 * 环境没有 DOM（不引 jsdom），所以结构用 renderToStaticMarkup 验；
 * 但"点按钮真的会调到回调"这一条是组件的全部意义所在，
 * 服务端渲染验不出来——直接调用组件函数拿元素树，再手动调它的 onClick。
 * 这比引入 @testing-library 轻得多，也没有多一个依赖。
 */
type FoundButton = { props: { onClick: () => void; disabled?: boolean } };

/** 从元素树里按 type 找按钮：按位置找会在"有没有 hint"变化时错位 */
function findButton(tree: unknown): FoundButton | null {
  if (typeof tree !== "object" || tree === null) return null;
  const element = tree as { type?: unknown; props?: Record<string, unknown> };
  // 引导按钮现在是一个共用组件（FeedbackActionButton）：元素树里那一层是函数组件，
  // 不是 <button>。把它当普通函数调一次拿到它渲染出的元素——它自己不带 hook，
  // 所以这样调是安全的（带 hook 的组件不能这么验，见下面 DelayedSkeleton 的用例）。
  if (typeof element.type === "function") {
    return findButton((element.type as (props: Record<string, unknown>) => unknown)(element.props ?? {}));
  }
  if (element.type === "button") return element as FoundButton;
  const children = element.props?.children;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    // 按钮可能被包在一层里（当前没有，但结构会变；按 type 找比按位置稳）
    const nested = findButton(child);
    if (nested !== null) return nested;
  }
  return null;
}
describe("EmptyState", () => {
  it("标题、说明与引导动作都渲染出来", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        title: "还没有同事",
        hint: "点下面的「+ 新建 Bot」",
        action: { label: "新建 Bot", onClick: () => undefined, testId: "empty-create" },
      }),
    );
    expect(html).toContain("还没有同事");
    expect(html).toContain("点下面的「+ 新建 Bot」");
    expect(html).toContain('data-testid="empty-create"');
    expect(html).toContain("新建 Bot");
    // 空态不是"出事了"：不能带 role=alert，否则读屏每次进面板都播报一遍
    expect(html).not.toContain('role="alert"');
  });

  it("没有动作时不摆一个点了没反应的按钮", () => {
    const html = renderToStaticMarkup(createElement(EmptyState, { title: "还没有对话" }));
    expect(html).not.toContain("feedback__action");
  });

  it("动作按钮的 onClick 真的调到回调", () => {
    const onClick = vi.fn();
    const button = findButton(EmptyState({ title: "t", action: { label: "重试", onClick } }));
    expect(button).not.toBeNull();
    button?.props.onClick();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("ErrorState", () => {
  it("原因与重试按钮都在；用 role=alert 让读屏播报", () => {
    const html = renderToStaticMarkup(
      createElement(ErrorState, {
        title: "没能读到你的同事",
        detail: "HTTP 500",
        onRetry: () => undefined,
      }),
    );
    expect(html).toContain("没能读到你的同事");
    expect(html).toContain("HTTP 500");
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="error-state-retry"');
  });

  it("重试中按钮禁用并改写文案，防止连点", () => {
    const html = renderToStaticMarkup(
      createElement(ErrorState, {
        title: "失败",
        onRetry: () => undefined,
        retrying: true,
      }),
    );
    expect(html).toContain("重试中…");
    expect(html).toContain('disabled=""');
  });

  it("没有重试动作时只给原因（4xx 再点也没用的那种）", () => {
    const html = renderToStaticMarkup(
      createElement(ErrorState, { title: "失败了", detail: "没有权限" }),
    );
    expect(html).toContain("没有权限");
    expect(html).not.toContain("error-state-retry");
  });

  it("没有 detail 时不编造一句「未知错误」", () => {
    const html = renderToStaticMarkup(createElement(ErrorState, { title: "失败了" }));
    expect(html).not.toContain("未知");
    expect(html).not.toContain("feedback__detail");
  });

  it("重试按钮的 onClick 真的调到回调", () => {
    const onRetry = vi.fn();
    const button = findButton(ErrorState({ title: "t", onRetry }));
    expect(button).not.toBeNull();
    button?.props.onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("Skeleton", () => {
  it("行数按调用方给的来，且读屏能念出在等什么", () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { lines: 4, label: "正在读取同事列表" }));
    // 每条灰条一个 feedback__bone
    expect(html.match(/feedback__bone/g)?.length).toBe(4);
    expect(html).toContain('aria-label="正在读取同事列表"');
    // 灰条本身不是内容，读屏不该念
    expect(html).toContain('aria-hidden="true"');
  });

  it("行数为 0 也给一条：空骨架等于什么都不显示", () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { lines: 0 }));
    expect(html.match(/feedback__bone/g)?.length).toBe(1);
  });
});

/**
 * 延迟骨架的"前 120ms 什么都不画"。
 *
 * 只能验首帧：定时器到点之后的分支没有 DOM（也没有渲染器跑 effect）验不出来，
 * 它由 e2e/four-states.spec.ts 用"故意慢 600ms 的响应"覆盖——
 * 那条用例同时反证"慢加载时不能先画空态"。
 *
 * 这里走 renderToStaticMarkup 而不是直接调组件函数：组件里有 hook，
 * 像普通函数那样调会 "Invalid hook call"；服务端渲染是真渲染器，effect 不跑，
 * 正好就是"首帧"。
 */
describe("DelayedSkeleton", () => {
  it("首帧什么都不画：几十毫秒就回来的请求不该在屏幕上闪一下", () => {
    const html = renderToStaticMarkup(
      createElement(DelayedSkeleton, { lines: 3, testId: "x-skeleton" }),
    );
    expect(html).toBe("");
  });
});
