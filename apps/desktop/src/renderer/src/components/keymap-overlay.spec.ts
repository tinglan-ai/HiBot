import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseShortcut } from "../lib/keys.js";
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

  it("全局组里每个键都写进去了：Ctrl+K / Ctrl+, / Ctrl+N / Ctrl+1~4", () => {
    const global = KEYMAP_GROUPS.find((group) => group.title === "全局");
    expect(global).toBeDefined();
    const written = (global?.entries ?? []).flatMap((entry) => entry.shortcuts);
    for (const key of ["Ctrl+K", "Ctrl+,", "Ctrl+N", "Ctrl+1", "Ctrl+2", "Ctrl+3", "Ctrl+4", "Ctrl+/"]) {
      expect(written, key).toContain(key);
    }
    // 面板里显示的是同一份写法：逗号键不能被当成分隔符吃掉
    const html = render("other");
    for (const text of ["Ctrl+K", "Ctrl+,", "Ctrl+N", "Ctrl+1", "Ctrl+4"]) {
      expect(html, text).toContain(text);
    }
  });

  it("表里每个多字符键位都能被解析（拼错会静默失效）", () => {
    for (const group of KEYMAP_GROUPS) {
      for (const entry of group.entries) {
        for (const text of entry.shortcuts) {
          if (text.length === 1) continue;
          expect(parseShortcut(text), `${entry.label}：${text}`).not.toBeNull();
        }
      }
    }
  });

  it("不写没实现的快捷键：Ctrl+R 之类的规划项不在表里", () => {
    const html = render("other");
    // Ctrl+N / Ctrl+1..4 / Ctrl+Shift+P 已经做了（见上面那条），这里只剩真正的规划项。
    // Ctrl+Shift+P 原本也在这一行里：它被实装之后必须从"规划项"名单里删掉，
    // 否则这条守卫会变成"别让新功能上表"的反向锁。
    for (const planned of ["Ctrl+R", "Ctrl+Shift+C"]) {
      expect(html, planned).not.toContain(planned);
    }
  });
});
