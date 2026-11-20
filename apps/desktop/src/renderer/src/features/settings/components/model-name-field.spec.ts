import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelCapabilities } from "@hibot/protocol";
import type { HibotClient } from "../../../lib/client.js";
import { contrastRatio } from "../../../lib/contrast.js";
import { capabilityDetail, capabilitySource, capabilitySummary, ModelNameField } from "./model-name-field.js";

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
