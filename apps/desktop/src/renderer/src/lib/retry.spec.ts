import { describe, expect, it } from "vitest";
import { ApiError } from "./client.js";
import { canRetryAgain, planSendFailure, retryLabel } from "./retry.js";

describe("发送失败后的重试动作", () => {
  it("服务器已经收下这条消息 → 重新生成（不能再发一遍同一条）", () => {
    const action = planSendFailure({
      text: "帮我删掉 build",
      clientMessageId: "c-1",
      persistedMessageId: "m-1",
    });
    expect(action).toEqual({ kind: "regenerate", messageId: "m-1" });
    expect(retryLabel(action)).toBe("重新生成");
  });

  it("服务器没收到 → 用同一个幂等键重试", () => {
    const action = planSendFailure({
      text: "你好",
      clientMessageId: "c-2",
      persistedMessageId: null,
    });
    expect(action).toEqual({ kind: "send", text: "你好", clientMessageId: "c-2" });
    expect(retryLabel(action)).toBe("重试");
  });

  it("网络错误与 5xx 值得再试；明确的 4xx 不再给按钮", () => {
    expect(canRetryAgain(new TypeError("Failed to fetch"))).toBe(true);
    expect(canRetryAgain(new ApiError("网关挂了", 502))).toBe(true);
    expect(canRetryAgain(new ApiError("已经有回复", 409))).toBe(false);
    expect(canRetryAgain(new ApiError("不存在", 404))).toBe(false);
  });
});
