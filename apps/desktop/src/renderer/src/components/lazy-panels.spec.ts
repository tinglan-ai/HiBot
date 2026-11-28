import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PanelBoundary, PanelFallback } from "./panel-fallback.js";
import {
  LazyApprovalsPanel,
  LazyArchivedPanel,
  LazyBotFormModal,
  LazyCommandPaletteHost,
  LazyGroupCreateModal,
  LazyKeymapOverlay,
  LazyMemoryPanel,
  LazyOnboardingWizard,
  LazySessionsPanel,
  LazySettingsPanel,
  LazyTasksPanel,
  PANEL_PRELOAD,
} from "./lazy-panels.js";

/**
 * React.lazy 产出的对象带 `$$typeof = Symbol.for("react.lazy")`。
 * 用它确认"这真的是懒加载"——写成普通 import 的话组件本身是个函数，没有这个标记。
 */
const REACT_LAZY = Symbol.for("react.lazy");

/** 永不 resolve 的 promise：模拟 chunk 还在下载中 */
const never = (): Promise<never> => new Promise<never>(() => {});

const ALL_PANELS = {
  settings: LazySettingsPanel,
  approvals: LazyApprovalsPanel,
  tasks: LazyTasksPanel,
  archived: LazyArchivedPanel,
  sessions: LazySessionsPanel,
  group: LazyGroupCreateModal,
  keymap: LazyKeymapOverlay,
  botForm: LazyBotFormModal,
  commandPalette: LazyCommandPaletteHost,
  memory: LazyMemoryPanel,
  onboarding: LazyOnboardingWizard,
};

describe("懒加载面板清单", () => {
  it("所有弹层都是 React.lazy 对象，而不是被同步 import 进来的组件", () => {
    // 这条是这次改动最核心的验收：只要有一个面板被写成普通 import，
    // 它就会跟着首屏 bundle 一起下发，代码分割等于没做，而界面上完全看不出来。
    for (const [key, panel] of Object.entries(ALL_PANELS)) {
      expect((panel as unknown as Record<PropertyKey, unknown>).$$typeof, key).toBe(REACT_LAZY);
    }
  });

  it("每个预加载函数都能真的取到组件", async () => {
    // 懒加载最典型的坏法：import 路径写错。构建期不会报（chunk 照样产出），
    // 运行时用户点开面板才炸，而单测不覆盖的话只有手点才会发现。
    for (const [key, load] of Object.entries(PANEL_PRELOAD)) {
      expect(typeof (await load()), key).toBe("function");
    }
  });

  it("预加载拿到的就是面板自己：渲染出来带自己的 data-testid", async () => {
    // 只有"预取的那一份"和"真正挂上来的那一份"是同一个模块，点击时的预取
    // 才真的省掉了那一次请求；否则用户点完还要再等一次往返。
    const SettingsPanel = await PANEL_PRELOAD.settings();
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        client: {} as never,
        motion: "system",
        onMotionChange: () => {},
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    expect(html).toContain('data-testid="settings-panel"');
  });
});

describe("懒加载占位", () => {
  it("chunk 还没到货时渲染占位而不是空白，且带 role=status", () => {
    // "空白"是最糟的 fallback：用户点完看到什么都没变，会以为按钮坏了再点两次。
    // 占位必须有文字、有遮罩（.settings 提供），读屏也要能念出来。
    const html = renderToStaticMarkup(
      createElement(PanelBoundary, null, createElement(() => {
        throw never();
      })),
    );
    expect(html).toContain("打开中…");
    expect(html).toContain('data-testid="panel-loading"');
    expect(html).toContain('role="status"');
    // 遮罩类名要在：没有它占位会挤在文档流里，把主界面顶下去
    expect(html).toContain("settings--loading");
  });

  it("每个面板各自一个边界：一个面板在加载不会把别的也换成占位", () => {
    // 共用一个 Suspense 的话，打开 A 时正在加载的 B 会把 A 的内容也顶成 fallback。
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(PanelBoundary, null, createElement("b", null, "已就绪的面板")),
        createElement(PanelBoundary, null, createElement(() => {
          throw never();
        })),
      ),
    );
    expect(html).toContain("已就绪的面板");
    expect(html).toContain("打开中…");
  });

  it("占位本身能被静态渲染出来（不会自己再抛错）", () => {
    // fallback 里抛错会让整个边界崩掉：用户看到的是白屏，而控制台里是一条
    // 和"面板打不开"毫无关系的错误。
    expect(renderToStaticMarkup(createElement(PanelFallback))).toContain("打开中…");
  });
});
