import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HibotClient } from "../../../lib/client.js";
import { ImageSection } from "./image-section.js";
import { SettingsPanel } from "../components/settings-panel.js";

/**
 * 生图区的接线与「假空态」防线。
 *
 * 没有 DOM，renderToStaticMarkup 也不跑 useEffect：组件停在"还没拉到"的默认态，
 * 正好能钉住两件事——没读到时不把它画成"没配置"，以及这一区确实挂进了设置面板。
 * 真实读写（保存、错误态、尾号）由宿主接口保证，这里不假装验过。
 */
// 只用来过类型：默认态下组件一次都不会调它（useEffect 在静态渲染里不跑）
const client = {} as unknown as HibotClient;

describe("生图区", () => {
  it("还没读到时不画成「没配置」：给的是「正在读取」，也不提前摆出表单", () => {
    const html = renderToStaticMarkup(createElement(ImageSection, { client }));

    expect(html).toContain('data-testid="settings-image"');
    expect(html).toContain('data-testid="settings-image-loading"');
    expect(html).toContain("正在读取生图配置…");
    // 读到之前不许下"还没配好"的结论：那会让用户以为自己的配置被删了
    expect(html).not.toContain("还没配好");
    // 表单等数据到位才出：加载态里不该出现输入框与保存按钮
    expect(html).not.toContain('data-testid="settings-image-save"');
    expect(html).not.toContain('data-testid="settings-image-baseurl"');
  });

  it("是独立的一区：不复用网关表单的字段，也不混进网关那一张表单", () => {
    const html = renderToStaticMarkup(createElement(ImageSection, { client }));

    // 网关那套 testid 一个都不该出现在这一区里
    expect(html).not.toContain('data-testid="settings-baseurl"');
    expect(html).not.toContain('data-testid="settings-apikey"');
    expect(html).not.toContain('data-testid="settings-save"');
    // 但必须自己说清"另一个网关"这件事
    expect(html).toContain("生图走的是另一个网关");
  });

  it("默认只渲染网关表单，分类导航保留生图入口", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        client,
        motion: "system",
        onMotionChange: () => undefined,
        onClose: () => undefined,
        onSaved: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="settings-nav-image"');
    expect(html).toContain('data-testid="settings-provider-name"');
    expect(html).not.toContain('data-testid="settings-image"');
  });
});
