import { describe, expect, it } from "vitest";
import { explainModelError } from "../src/model-error.js";

/**
 * 上下文超限的报错要翻成人话，而且**只在确实是超限时**翻。
 *
 * 判定错一边的代价不对称：
 * - 该翻没翻：用户读到一句英文技术话，看不懂，但这只是不贴心；
 * - 不该翻却翻了：用户被引去"新开一段对话"，而他真正该做的是换模型、改参数、
 *   或者去看 401 里的密钥——那条一次都没被读到的原文才是线索。
 * 所以判据收得很紧：状态码必须是 400/413，且 detail 里"上下文/长度"与"越界"两族
 * 特征都在。拿不准就原样返回。
 */

/** 人话里必须出现的下一步（用户看完就知道做什么）。整句必须是连着的，不是两半 */
const ADVICE = "这段对话太长了，建议新开一段对话再问";

describe("explainModelError", () => {
  it("OpenAI 兼容网关的上下文超限：翻成人话并建议新开对话", () => {
    const raw =
      "模型服务返回 400：This model's maximum context length is 128000 tokens. However, your messages resulted in 200000 tokens. Please reduce the length of the messages.";
    const explained = explainModelError(raw);
    expect(explained.suggestNewChat).toBe(true);
    expect(explained.message).toContain("这段对话太长了");
    expect(explained.message).toContain(ADVICE);
    // 不把英文原文甩回去：那句"reduce the length"用户没法照着做
    expect(explained.message).not.toContain("tokens");
  });

  it("中文措辞同样认（上下文长度超出上限）", () => {
    const explained = explainModelError("模型服务返回 400：请求失败：上下文长度超出上限（约 13 万 tokens）");
    expect(explained.suggestNewChat).toBe(true);
    expect(explained.message).toContain(ADVICE);
  });

  it("413 也算内容太大（prompt is too long）", () => {
    const explained = explainModelError("模型服务返回 413：prompt is too long: 210000 tokens > 200000 maximum");
    expect(explained.suggestNewChat).toBe(true);
    expect(explained.message).toContain(ADVICE);
  });

  it("401 / 429 / 500 一律原样返回：那不是「太长」", () => {
    const detail = "maximum context length is 128000 tokens";
    for (const status of [401, 429, 500]) {
      const raw = `模型服务返回 ${status}：${detail}`;
      expect(explainModelError(raw)).toEqual({ message: raw, suggestNewChat: false });
    }
  });

  it("只说 tokens、其实是参数写错：不命中", () => {
    const raw = "模型服务返回 400：unsupported parameter: max_tokens";
    expect(explainModelError(raw)).toEqual({ message: raw, suggestNewChat: false });
  });

  it("空串与不是网关报错的形状：原样返回", () => {
    expect(explainModelError("")).toEqual({ message: "", suggestNewChat: false });
    const failed = "模型请求失败：fetch failed";
    expect(explainModelError(failed)).toEqual({ message: failed, suggestNewChat: false });
    // 状态码本身缺失，哪怕 detail 里全是超限的字：不知道是不是客户端错误就不翻
    const noStatus = "This model's maximum context length is 128000 tokens";
    expect(explainModelError(noStatus)).toEqual({ message: noStatus, suggestNewChat: false });
  });

  it("HTML 错误页不命中（内联样式里的 max-width/content-length 不算特征）", () => {
    const html =
      "模型服务返回 400：<html><head><style>img{max-width:100%;width:320px}</style></head><body>400 Bad Request</body></html>";
    expect(explainModelError(html)).toEqual({ message: html, suggestNewChat: false });
  });
});
