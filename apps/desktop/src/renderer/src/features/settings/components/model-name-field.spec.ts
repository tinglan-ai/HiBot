import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCapabilities } from "@hibot/protocol";
import type { HibotClient } from "../../../lib/client.js";
import { contrastRatio } from "../../../lib/contrast.js";
import { capabilityDetail, capabilitySource, capabilitySummary, ModelNameField } from "./model-name-field.js";

/**
 * 三枚徽标的文案由组件内部的 capabilities state 驱动，而 renderToStaticMarkup
 * 既不跑 effect、也没有可点的按钮。仓库没有 jsdom，所以这里只替换 React.useState：
 * 前三个 state 依次是 catalog / busy / loadError，第四个正是 capabilities；其余 state
 * 保持组件写的初始值。产品代码一行不改，测的仍是组件真实的渲染分支与文案。
 */
const mockState = vi.hoisted(() => ({
  capabilities: null as ModelCapabilities | null,
  slot: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: ((initial: unknown) => {
      const slot = mockState.slot++;
      const preset = slot === 3 ? mockState.capabilities : null;
      const value = preset ?? (typeof initial === "function" ? (initial as () => unknown)() : initial);
      return [value, () => undefined];
    }) as unknown as typeof actual.useState,
  };
});

/** 组件只要 client 的清单方法；静态渲染不触发点击，给个空壳就够 */
const client = {} as unknown as HibotClient;

const baseProps = {
  client,
  value: "m-a",
  onChange: () => {},
  label: "模型名",
  placeholder: "例如 deepseek-v3.2",
  testId: "settings-model",
};

/** 静态渲染后从 HTML 里取某枚徽标的纯文本 */
function badgeText(html: string, testId: string): string | null {
  const match = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)`).exec(html);
  return match?.[1] ?? null;
}

/** 把 capabilities 放进组件的第 4 个 state，渲染一次能力区 */
function renderBadges(capabilities: ModelCapabilities | null): string {
  mockState.slot = 0;
  mockState.capabilities = capabilities;
  return renderToStaticMarkup(
    createElement(ModelNameField, { ...baseProps, providerId: "p1", showCapability: true }),
  );
}

describe("ModelNameField", () => {
  it("渲染输入框、获取按钮与 datalist；还没选到网关时按钮禁用并说明原因", () => {
    const html = renderToStaticMarkup(
      createElement(ModelNameField, {
        ...baseProps,
        providerId: null,
        disabledHint: "先保存这个网关，再获取模型列表",
      }),
    );
    expect(html).toContain('data-testid="settings-model"');
    expect(html).toContain("获取模型列表");
    expect(html).toContain("<datalist");
    expect(html).toContain("先保存这个网关，再获取模型列表");
    expect(html).toContain("disabled");
  });

  it("有网关时按钮可用，表单校验红字原样显示", () => {
    const html = renderToStaticMarkup(
      createElement(ModelNameField, { ...baseProps, providerId: "p1", fieldError: "模型名不能为空" }),
    );
    expect(html).not.toContain("disabled");
    expect(html).toContain("模型名不能为空");
  });

  it("未检测时只有操作说明，不摆一条空的检测旁注", () => {
    const html = renderToStaticMarkup(
      createElement(ModelNameField, { ...baseProps, providerId: "p1", showCapability: true }),
    );
    expect(html).toContain('data-testid="model-capability-hint"');
    expect(html).toContain("会发三次极小的真实请求");
    // 未检测时的操作说明不能被两行上限截断（64 token 这句是花钱提示）
    expect(html).not.toContain("model-capability__hint");
    expect(html).not.toContain('data-testid="model-capability-source"');
    expect(html).not.toContain("刚刚检测");
  });
});

/** 一次典型探测：三项都有结论、每项都有自己的原因 */
const CAPABILITIES: ModelCapabilities = {
  tools: false,
  reason:
    '网关不接受 tools 参数（HTTP 400）：{"error":{"message":"invalid request: tools is not supported","type":"invalid_request_error"}}',
  stream: false,
  streamReason: "网关收下了 stream 参数，回的是整块 JSON（悄悄降级了）",
  reasoning: false,
  reasoningReason: "网关照常答了话，但回包里没有思考字段（这个模型不产思考内容）",
  embeddings: "unknown",
  probedAt: Date.UTC(2026, 10, 20, 4, 0, 0),
};

describe("能力说明文案", () => {
  it("主说明只拼三项原因，不再出现「刚刚检测 · 测的是…」的第三段", () => {
    const text = capabilitySummary(CAPABILITIES);
    expect(text).toBe(
      [
        // 网关原始 JSON 回包不铺到界面上：只留人话前缀
        "网关不接受 tools 参数（HTTP 400）",
        "网关收下了 stream 参数，回的是整块 JSON（悄悄降级了）",
        "网关照常答了话，但回包里没有思考字段（这个模型不产思考内容）",
      ].join("；"),
    );
    expect(text).not.toContain("{");
    expect(text).not.toContain("刚刚检测");
    expect(text).not.toContain("测的是网关上配的那个模型");
    // 视觉上被省掉的 JSON 原文不能真丢：悬停的完整文案里还在
    expect(capabilityDetail(CAPABILITIES)).toContain('{"error"');
  });

  it("检测时间与检测对象降级成独立旁注", () => {
    expect(capabilitySource(CAPABILITIES, CAPABILITIES.probedAt)).toBe("刚刚检测 · 测的是网关上配的那个模型");
    expect(capabilitySource(CAPABILITIES, CAPABILITIES.probedAt + 125_000)).toBe(
      "2 分钟前检测 · 测的是网关上配的那个模型",
    );
  });

  it("主说明与旁注用的文字色，在两种主题的面板上都过 4.5:1", () => {
    /*
     * 依据 00-tokens.css 的实测值。
     * 浅色 --color-text-secondary / --color-text-tertiary 都是 --n-700 #706762，面板 --color-surface #ffffff；
     * 暗色 secondary = --n-300 #e7e1de、tertiary = --n-400 #d7cfcb，面板 #1e1815。
     * 12px 说明文字属于正文，门槛 4.5:1，不是大字那档 3:1。
     */
    expect(contrastRatio("#706762", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#e7e1de", "#1e1815")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#d7cfcb", "#1e1815")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("能力徽标三态", () => {
  /** 三项都支持：文案与配色都走 ok 分支 */
  const SUPPORTED: ModelCapabilities = {
    tools: true,
    stream: true,
    reasoning: true,
    embeddings: true,
    reason: "工具调用正常",
    streamReason: "流式输出正常",
    reasoningReason: "思考内容正常",
    probedAt: Date.UTC(2026, 10, 20, 4, 0, 0),
  };

  beforeEach(() => {
    mockState.slot = 0;
    mockState.capabilities = null;
  });

  it("三项都支持：三枚徽标分别写「支持工具 / 流式：支持 / 思考：支持」", () => {
    const html = renderBadges(SUPPORTED);
    expect(badgeText(html, "model-capability")).toBe("支持工具");
    expect(badgeText(html, "model-capability-stream")).toBe("流式：支持");
    expect(badgeText(html, "model-capability-reasoning")).toBe("思考：支持");
  });

  it("三项都不支持：工具徽标说只能纯对话，流式与思考各说各的不支持", () => {
    const html = renderBadges({ ...SUPPORTED, tools: false, stream: false, reasoning: false });
    expect(badgeText(html, "model-capability")).toBe("不支持工具（只能纯对话）");
    expect(badgeText(html, "model-capability-stream")).toBe("流式：不支持");
    expect(badgeText(html, "model-capability-reasoning")).toBe("思考：不支持");
  });

  it("还没检测（capabilities=null）：三枚徽标都是「未检测」，不能冒充结论", () => {
    const html = renderBadges(null);
    expect(badgeText(html, "model-capability")).toBe("未检测");
    expect(badgeText(html, "model-capability-stream")).toBe("流式：未检测");
    expect(badgeText(html, "model-capability-reasoning")).toBe("思考：未检测");
    expect(badgeText(html, "embeddings-capability")).toBe("未探测");
    expect(html).toContain('data-testid="probe-embeddings"');
    expect(html).toContain("重新探测");
  });

  it("Embedding / 语义召回三态文案与状态严格对应", () => {
    expect(badgeText(renderBadges({ ...SUPPORTED, embeddings: true }), "embeddings-capability")).toBe("已支持（下一轮启用）");
    expect(badgeText(renderBadges({ ...SUPPORTED, embeddings: false }), "embeddings-capability")).toBe("不支持");
    expect(badgeText(renderBadges({ ...SUPPORTED, embeddings: "unknown" }), "embeddings-capability")).toBe("未探测");
  });
});
