import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { parseShortcut } from "../lib/keys.js";
import {
  KEY_COMMANDS,
  NO_OVERRIDES,
  applyOverride,
  resetAllOverrides,
} from "../lib/keymap.js";
import { KEYMAP_STATIC_GROUPS, KeymapOverlay, keymapGroups, type KeymapGroup } from "./keymap-overlay.js";

/**
 * 速查浮层的静态结构。组件测试环境没有 DOM（不引 jsdom），
 * 打开/关闭与"改了键之后表上写的是新键"由 e2e/keys.spec.ts 与
 * e2e/keymap-custom.spec.ts 在真 Electron 里验收。
 */
const render = (platform: "mac" | "other"): string =>
  renderToStaticMarkup(createElement(KeymapOverlay, { platform, onClose: () => undefined }));

/** 全部四组的原始写法（未按平台格式化）。断言表里写了什么用它 */
const groups = (): readonly KeymapGroup[] => keymapGroups(NO_OVERRIDES);

const shortcutsOf = (title: string): readonly string[] =>
  (groups().find((group) => group.title === title)?.entries ?? []).flatMap((entry) => entry.shortcuts);

describe("KeymapOverlay", () => {
  afterEach(() => {
    // 模块级状态是全局的：一条用例改了键要还原，否则后面的用例看到别人的配置
    resetAllOverrides();
  });

  it("分四组：全局 / 对话 / 审批 / 任务", () => {
    expect(groups().map((group) => group.title)).toEqual(["全局", "对话", "审批", "任务"]);
    const html = render("other");
    expect(html.match(/data-testid="keymap-group"/g)).toHaveLength(4);
    for (const title of ["全局", "对话", "审批", "任务"]) expect(html).toContain(`>${title}<`);
  });

  it("是一个带标题的模态框，且有关闭按钮（既有 testid 不动：120 条 e2e 靠它们）", () => {
    const html = render("other");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="keymap-title"');
    expect(html).toContain('data-testid="keymap-close"');
  });

  it("有一颗进改键界面的按钮", () => {
    // 改键入口只在这里：设置面板里没有它的位置，Ctrl+/ 才是最常想起"键位"的地方
    expect(render("other")).toContain('data-testid="keymap-customize"');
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
    for (const group of groups()) {
      for (const entry of group.entries) {
        expect(entry.shortcuts.length, entry.label).toBeGreaterThan(0);
        for (const text of entry.shortcuts) expect(text.trim(), entry.label).not.toBe("");
      }
    }
  });

  it("守卫：只列真的能按的键——表里每个多字符键位都能被解析（拼错会静默失效）", () => {
    for (const group of groups()) {
      for (const entry of group.entries) {
        for (const text of entry.shortcuts) {
          if (text.length === 1) continue;
          expect(parseShortcut(text), `${entry.label}：${text}`).not.toBeNull();
        }
      }
    }
  });

  it("全局组来自注册表：直达键与字号各并成一行，末尾补 Esc", () => {
    const entries = groups().find((group) => group.title === "全局")?.entries ?? [];
    // 速查表里四颗直达键并成一行：并排记比记四次好扫读，也不会把表撑出滚动条
    expect(entries.map((entry) => entry.label)).toEqual([
      "打开命令面板",
      "直达：对话 / 任务 / 需要你 / 设置",
      "打开设置",
      "新建一个对话",
      "开一扇新窗口",
      "切换浅色 / 深色",
      "按内容搜索对话",
      "折叠 / 展开左边的 Bot 列表",
      "打开 / 关闭这张速查表",
      "字号：放大 / 缩小 / 恢复默认",
      "关闭最上层的浮层",
    ]);
    expect(entries[1]?.shortcuts).toEqual(["Ctrl+1", "Ctrl+2", "Ctrl+3", "Ctrl+4"]);
    // 三档字号共用一行，键各自独立（各自能改）
    expect(entries[9]?.shortcuts).toEqual(["Ctrl+Alt+=", "Ctrl+Alt+-", "Ctrl+Alt+0"]);
  });

  it("注册表里每条命令都在表上（四组都算）：漏一条等于少告诉用户一个能按的键", () => {
    // 分组标题与 KeyGroup 一一对应（keymapGroups 就是按 KEY_GROUPS 生成的四组）
    const titles: Record<string, string> = { global: "全局", chat: "对话", approval: "审批", tasks: "任务" };
    for (const command of KEY_COMMANDS) {
      const written = shortcutsOf(titles[command.group] ?? "");
      expect(written, command.id).toContain(command.defaultShortcut);
    }
  });

  it("全局组里每个默认键都写进去了：Ctrl+K / Ctrl+, / Ctrl+N / Ctrl+Shift+N / Ctrl+1~4 / Ctrl+/", () => {
    const written = shortcutsOf("全局");
    for (const key of ["Ctrl+K", "Ctrl+,", "Ctrl+N", "Ctrl+Shift+N", "Ctrl+1", "Ctrl+2", "Ctrl+3", "Ctrl+4", "Ctrl+/", "Esc"]) {
      expect(written, key).toContain(key);
    }
    // 面板里显示的是同一份写法：逗号键不能被当成分隔符吃掉
    const html = render("other");
    for (const text of ["Ctrl+K", "Ctrl+,", "Ctrl+N", "Ctrl+1", "Ctrl+4"]) {
      expect(html, text).toContain(text);
    }
  });

  it("用户改过键之后，表上写的是新键而不是出厂默认", () => {
    expect(applyOverride("open-settings", parseShortcut("Alt+,")).ok).toBe(true);
    const written = keymapGroups({ "open-settings": "Alt+," })
      .find((group) => group.title === "全局")
      ?.entries.flatMap((entry) => entry.shortcuts);
    expect(written).toContain("Alt+,");
    expect(written).not.toContain("Ctrl+,");

    // 渲染出来也要跟着变（组件读的是模块级注册表，不是某处传进来的副本）
    const html = render("other");
    expect(html).toContain("Alt+,");
    expect(html).not.toContain("Ctrl+,");
  });

  it("手写三组与注册表不重复：对话/审批/任务里的键不是命令键", () => {
    // 全局组已经不在这里了，它由注册表生成（见上一条）
    expect(KEYMAP_STATIC_GROUPS.map((group) => group.title)).toEqual(["对话", "审批", "任务"]);
  });

  it("不写没实现的快捷键：Ctrl+R 之类的规划项不在表里", () => {
    const html = render("other");
    // Ctrl+N / Ctrl+1..4 / Ctrl+Shift+P 已经做了（见上面那条），这里只剩真正的规划项。
    // 规划项一旦实装就必须从这份名单里删掉，否则这条守卫会变成"别让新功能上表"的反向锁。
    // Ctrl+Shift+C（复制最后一条回复）与 Ctrl+Shift+E（导出 Markdown）已经实装，从名单里删掉
    for (const planned of ["Ctrl+R", "Ctrl+F", "Ctrl+J", "F11"]) {
      expect(html, planned).not.toContain(planned);
    }
  });
});
