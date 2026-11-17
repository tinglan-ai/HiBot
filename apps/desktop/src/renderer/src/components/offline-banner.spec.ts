import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { OfflineBanner, offlineBannerText } from "./offline-banner.js";

/**
 * 离线黄条。
 *
 * 环境没有 DOM（不引 jsdom）：结构用 renderToStaticMarkup 验，
 * "点关闭真的调到回调"直接调用组件函数拿元素树再手调 onClick（同 feedback.spec.ts）。
 * 文案单独测 pure 函数——它是这条功能最需要"哪几种情况必须说出来"的地方。
 */
const base = { phase: "offline" as const, pending: 0, onClose: () => undefined };

/** 从元素树里按 type 找按钮：按位置找会在文案里多一个元素时错位 */
function findButton(tree: unknown): { props: { onClick: () => void; "aria-label"?: string } } | null {
  const node = tree as { props?: { children?: unknown } } | null;
  const children = node?.props?.children;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (typeof child !== "object" || child === null) continue;
    const element = child as { type?: unknown; props?: Record<string, unknown> };
    if (element.type === "button") {
      return element as { props: { onClick: () => void; "aria-label"?: string } };
    }
    const nested = findButton(child);
    if (nested !== null) return nested;
  }
  return null;
}

describe("offlineBannerText", () => {
  it("断线时说明状态，并说清排队几条、恢复后会自动发", () => {
    const text = offlineBannerText({ ...base, pending: 1 });
    expect(text).toContain("离线");
    expect(text).toContain("待发送 1 条");
    expect(text).toContain("自动发");
  });

  it("队列为空时不写「待发送 0 条」：那读起来像字没被记住", () => {
    const text = offlineBannerText(base);
    expect(text).toContain("离线");
    expect(text).not.toContain("待发送");
  });

  it("丢了消息必须说出来，还要说清为什么（上限 5 条）", () => {
    const text = offlineBannerText({ ...base, pending: 5, dropped: 2 });
    expect(text).toContain("待发送 5 条");
    expect(text).toContain("已丢弃 2 条");
    expect(text).toContain("5 条");
  });

  it("重连中不说「离线」：两种状态要说成两件事", () => {
    const text = offlineBannerText({ ...base, phase: "reconnecting", pending: 2 });
    expect(text).toContain("正在重连");
    expect(text).not.toContain("当前离线");
    expect(text).toContain("待发送 2 条");
  });

  it("恢复时说清真的送出去几条（用户要能核对有没有漏）", () => {
    expect(offlineBannerText({ ...base, phase: "recovered", sent: 2 })).toBe("已恢复连接 · 已发出 2 条");
    // 队列本来就是空的：一句"已恢复连接"就够，不摆一个"已发出 0 条"
    expect(offlineBannerText({ ...base, phase: "recovered" })).toBe("已恢复连接");
  });

  it("恢复时也带着丢弃数：绿条只说一句「好了」就把丢掉的话掩过去了", () => {
    const text = offlineBannerText({ ...base, phase: "recovered", sent: 3, dropped: 1 });
    expect(text).toContain("已恢复连接");
    expect(text).toContain("已丢弃 1 条");
  });
});

describe("OfflineBanner", () => {
  it("读屏要能听到：role=status + aria-live=polite（不抢正在打字的人）", () => {
    const html = renderToStaticMarkup(createElement(OfflineBanner, { ...base, pending: 2 }));
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain("待发送 2 条");
  });

  it("状态不只靠颜色：离线与恢复的文案本身不同", () => {
    const offline = renderToStaticMarkup(createElement(OfflineBanner, { ...base, pending: 1 }));
    const recovered = renderToStaticMarkup(
      createElement(OfflineBanner, { ...base, phase: "recovered" as const, sent: 1 }),
    );
    expect(offline).toContain("离线");
    expect(recovered).toContain("已恢复连接");
    expect(recovered).not.toContain("当前离线");
  });

  it("关闭按钮有可访问名字，点了真的调到回调", () => {
    const onClose = vi.fn();
    const button = findButton(OfflineBanner({ ...base, onClose }));
    expect(button).not.toBeNull();
    expect(button?.props["aria-label"]).toBe("关闭离线提示");
    button?.props.onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("阶段落在类名上（样式按它换黄/绿），data-testid 供 e2e 定位", () => {
    const html = renderToStaticMarkup(
      createElement(OfflineBanner, { ...base, phase: "recovered" as const, sent: 1 }),
    );
    expect(html).toContain("offline-banner--recovered");
    expect(html).toContain('data-testid="offline-banner"');
    expect(html).toContain('data-testid="offline-close"');
  });
});
