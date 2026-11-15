import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HibotClient } from "../../../lib/client.js";
import { ModelNameField } from "./model-name-field.js";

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
});
