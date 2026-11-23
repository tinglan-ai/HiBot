import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { parseShortcut } from "../../lib/keys.js";
import { KEY_COMMANDS, applyOverride, resetAllOverrides } from "../../lib/keymap.js";
import { KeymapSettings } from "./keymap-settings.js";

/**
 * 改键弹层的静态结构。
 *
 * 环境没有 DOM（不引 jsdom），所以"按下新键之后键真的变了""冲突时红字出现在那一行"
 * 这类交互由 e2e/keymap-custom.spec.ts 在真 Electron 里验收；
 * 录制本身的判定（按下什么算一个可用的组合）在 lib/keymap.spec.ts 里。
 * 这里钉的是**结构**：哪些行、哪些按钮、只读行有没有写清原因。
 */
const render = (): string =>
  renderToStaticMarkup(
    createElement(KeymapSettings, { platform: "other" as const, onBack: () => undefined }),
  );

/**
 * 取出某个按钮的整个开标签。
 *
 * 不直接 expect(html).toContain('data-testid="x" disabled')：React 输出属性的顺序
 * 不是我们能假设的（实测 disabled 会排在 data-testid 前面），按顺序拼字符串会写出
 * 只在这一个版本成立、升级 React 就红的断言。
 */
function tagOf(html: string, testId: string): string {
  const index = html.indexOf(`data-testid="${testId}"`);
  if (index < 0) return "";
  const start = html.lastIndexOf("<button", index);
  const end = html.indexOf(">", index);
  return html.slice(start, end + 1);
}

describe("KeymapSettings", () => {
  afterEach(() => {
    resetAllOverrides();
  });

  it("是个带标题的模态框，底部有返回速查表与全部恢复默认", () => {
    const html = render();
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="keymap-settings-title"');
    expect(html).toContain('data-testid="keymap-settings-back"');
    expect(html).toContain('data-testid="keymap-reset-all"');
  });

  it("按四组分，且只渲染有命令的那几组（空分组比少一组更让人困惑）", () => {
    const populated = ["global", "chat", "approval", "tasks"].filter((group) =>
      KEY_COMMANDS.some((command) => command.group === group),
    );
    const html = render();
    // 渲染出来的组数等于"有命令的组数"：写死 4 就测不出那条过滤，写死 2 又会在加命令时误报
    expect(html.match(/data-testid="keymap-settings-group"/g)).toHaveLength(populated.length);
    // 四组现在都有可注册的命令（审批：跳到审批中心；任务：停止正在跑的任务），
    // 所以这条同时钉住"四组都能改"——某组只剩原生键时 populate 会少一个，这里立刻红
    expect(populated).toEqual(["global", "chat", "approval", "tasks"]);
  });

  it("每个可改的命令都有「改」与「恢复默认」，并显示当前键", () => {
    const html = render();
    for (const command of KEY_COMMANDS) {
      if (!command.customizable) continue;
      expect(html, command.id).toContain(`data-testid="keymap-edit-${command.id}"`);
      expect(html, command.id).toContain(`data-testid="keymap-reset-${command.id}"`);
      expect(html, command.id).toContain(`data-testid="keymap-key-${command.id}"`);
    }
  });

  it("不可改的几条以只读行列出并写明原因（没有「改」按钮）", () => {
    const html = render();
    for (const id of ["open-keymap", "scroll-to-start", "scroll-to-end", "new-window"]) {
      expect(html, id).toContain(`data-testid="keymap-fixed-${id}"`);
      expect(html, id).not.toContain(`data-testid="keymap-edit-${id}"`);
    }
    // 原因不能是一句空话：读屏也要能念到
    expect(html).toContain("由 App 直接监听");
    expect(html).toContain("原生行为");
    // 外壳接管的 Ctrl+Shift+N 也要说清"为什么没有改的按钮"
    expect(html).toContain("由外壳（preload）直接接管");
  });

  it("每颗按钮都有可访问名字：同名按钮靠 aria-label 说出改的是哪一条", () => {
    const html = render();
    expect(html).toContain('aria-label="改「打开设置」的快捷键"');
    expect(html).toContain('aria-label="把「打开设置」恢复成默认（Ctrl+,）"');
  });

  it("没改过时「全部恢复默认」与该行的「恢复默认」都是禁用的（没有可恢复的东西）", () => {
    const html = render();
    expect(tagOf(html, "keymap-reset-all")).toContain('disabled=""');
    expect(tagOf(html, "keymap-reset-open-settings")).toContain('disabled=""');
  });

  it("改过键之后行里显示新键，「恢复默认」跟着可用", () => {
    expect(applyOverride("open-settings", parseShortcut("Alt+,")).ok).toBe(true);
    const html = render();
    expect(html).toContain('data-testid="keymap-key-open-settings">Alt+,<');
    // 全部恢复默认与那一行都不再禁用
    expect(tagOf(html, "keymap-reset-all")).not.toContain("disabled");
    expect(tagOf(html, "keymap-reset-open-settings")).not.toContain("disabled");
  });

  it("录制中的提示不在这里出现（静态渲染没有按下任何键）", () => {
    expect(render()).not.toContain("按下新键");
  });
});
