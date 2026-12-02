import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HibotClient } from "../../../lib/client.js";
import { SettingsPanel } from "./settings-panel.js";

// as: 静态渲染测结构，不会触发 client 方法调用
const dummyClient = {} as unknown as HibotClient;

describe("SettingsPanel 模型网关页 Embedding 能力展示", () => {
  it("复用 ModelNameField 并开启 showCapability，展示 Embedding 状态行与重新探测按钮", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        client: dummyClient,
        initialSection: "providers",
        motion: "system",
        onMotionChange: () => undefined,
        onClose: () => undefined,
        onSaved: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="embeddings-capability-row"');
    expect(html).toContain('data-testid="embeddings-capability">未探测</span>');
    expect(html).toContain('data-testid="probe-embeddings"');
    expect(html).toContain("重新探测");
  });
});
