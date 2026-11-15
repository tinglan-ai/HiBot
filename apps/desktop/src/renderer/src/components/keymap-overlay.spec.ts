import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { KEYMAP_GROUPS, KeymapOverlay } from "./keymap-overlay.js";

/**
 * 速查浮层的静态结构。组件测试环境没有 DOM（不引 jsdom），
 * 打开/关闭的交互由 e2e/keys.spec.ts 在真 Electron 里验收。
 */
const render = (platform: "mac" | "other"): string =>
  renderToStaticMarkup(createElement(KeymapOverlay, { platform, onClose: () => undefined }));

describe("KeymapOverlay", () => {
  it("分四组：全局 / 对话 / 审批 / 任务", () => {
    expect(KEYMAP_GROUPS.map((group) => group.title)).toEqual(["全局", "对话", "审批", "任务"]);
    const html = render("other");
    expect(html.match(/data-testid="keymap-group"/g)).toHaveLength(4);
    for (const title of ["全局", "对话", "审批", "任务"]) expect(html).toContain(`>${title}<`);
  });

  it("是一个带标题的模态框，且有关闭按钮", () => {
    const html = render("other");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="keymap-title"');
    expect(html).toContain('data-testid="keymap-close"');
  });

  it("Windows 显示 Ctrl+K，Mac 显示 ⌘K（同一份表，两种写法）", () => {
    expect(render("other")).toContain("Ctrl+K");
    expect(render("other")).toContain("Ctrl+/");
    const macHtml = render("mac");
    expect(macHtml).toContain("⌘K");
    expect(macHtml).not.toContain("Ctrl+K");
  });

  it("每条说明都至少有一个键，且键名不含空白", () => {
    // 空 shortcuts 会渲染出一个只有说明没有键的行，读屏念出来像坏掉了
    for (const group of KEYMAP_GROUPS) {
      for (const entry of group.entries) {
        expect(entry.shortcuts.length, entry.label).toBeGreaterThan(0);
        for (const text of entry.shortcuts) expect(text.trim(), entry.label).not.toBe("");
      }
    }
  });

  it("不写没实现的快捷键：Ctrl+R 之类的规划项不在表里", () => {
    const html = render("other");
    for (const planned of ["Ctrl+R", "Ctrl+Shift+C", "Ctrl+N", "Ctrl+1"]) {
      expect(html, planned).not.toContain(planned);
    }
  });
});
