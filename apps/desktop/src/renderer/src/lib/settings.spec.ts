import { describe, expect, it } from "vitest";
import { keyLabel, validateModelForm } from "./settings.js";

const form = (patch: Partial<{ baseURL: string; model: string; apiKey: string }> = {}) => ({
  baseURL: "https://gw.example.com/v1",
  model: "deepseek-v3.2",
  apiKey: "",
  ...patch,
});

describe("模型设置表单校验", () => {
  it("齐全时给出 PUT 载荷，密钥留空就整个键都不带", () => {
    const result = validateModelForm(form());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({ baseURL: "https://gw.example.com/v1", model: "deepseek-v3.2" });
    expect("apiKey" in result.payload).toBe(false);
  });

  it("填了密钥就带上（首尾空格裁掉）", () => {
    const result = validateModelForm(form({ apiKey: "  sk-abc  " }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.apiKey).toBe("sk-abc");
  });

  it("地址不是 http(s) 开头时拦住，并指出是地址的问题", () => {
    const result = validateModelForm(form({ baseURL: "gw.example.com/v1" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.baseURL).toContain("http://");
    expect(result.errors.model).toBeUndefined();
  });

  it("只写 http:// 也不够：后面得真有东西", () => {
    expect(validateModelForm(form({ baseURL: "https://" })).ok).toBe(false);
  });

  it("模型名只有空白算没填", () => {
    const result = validateModelForm(form({ model: "   " }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.model).toBe("模型名不能为空");
  });

  it("两个都不合法时两处报错一起给，用户不用改一次提交一次", () => {
    const result = validateModelForm({ baseURL: "", model: "", apiKey: "" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).toSorted()).toEqual(["baseURL", "model"]);
  });

  it("地址和模型名首尾空格在载荷里被裁掉", () => {
    const result = validateModelForm(form({ baseURL: "  https://gw.example.com/v1  ", model: " m1 " }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.baseURL).toBe("https://gw.example.com/v1");
    expect(result.payload.model).toBe("m1");
  });
});

describe("密钥尾号展示", () => {
  it("有尾号时给尾号形式的「已配置」", () => {
    expect(keyLabel("ab12")).toBe("已配置（sk-…ab12）");
  });

  it("没有密钥时直说没配", () => {
    expect(keyLabel(null)).toBe("未配置密钥");
  });
});
