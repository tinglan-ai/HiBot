import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@hibot/protocol";
import { chatReducer, initialChatState, messageText } from "./chat.js";

let seq = 0;
function ev<T extends DomainEvent["type"]>(
  type: T,
  payload: Omit<Extract<DomainEvent, { type: T }>, "type" | "seq" | "at">,
): DomainEvent {
  seq += 1;
  // 测试 helper：按 type 拼装完整事件。断言收敛在这里，业务测试不写 as。
  return { type, seq, at: Date.now(), ...payload } as unknown as DomainEvent;
}

const created = (id: string, role: "user" | "assistant", parts: Array<{ id: string; kind: "text" | "reasoning"; content: string }> = []) =>
  ev("message.created", {
    sessionId: "s1",
    message: { id, sessionId: "s1", role, createdAt: 1, parts },
  });

describe("会话事件折叠", () => {
  it("创建用户消息时带上初始片段（否则气泡是空的）", () => {
    const state = chatReducer(initialChatState, {
      type: "event",
      event: created("m1", "user", [{ id: "p1", kind: "text", content: "你好" }]),
    });
    expect(state.messages).toHaveLength(1);
    expect(messageText(state.messages[0]!)).toBe("你好");
  });

  it("delta 按 partId 累加，并标记流式中", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m2", "assistant") });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.delta", { sessionId: "s1", messageId: "m2", partId: "p2", kind: "text", delta: "你" }),
    });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.delta", { sessionId: "s1", messageId: "m2", partId: "p2", kind: "text", delta: "好" }),
    });

    expect(messageText(state.messages[0]!)).toBe("你好");
    expect(state.streamingId).toBe("m2");
  });

  it("同一事件重复到达不会重复追加（断线重放的幂等性）", () => {
    const delta = ev("message.part.delta", {
      sessionId: "s1", messageId: "m3", partId: "p3", kind: "text", delta: "x",
    });
    let state = chatReducer(initialChatState, { type: "event", event: created("m3", "assistant") });
    state = chatReducer(state, { type: "event", event: delta });
    // 注意：领域事件本身去重依赖 seq；这里验证的是"同一个 part 不会被重复建片段"
    state = chatReducer(state, { type: "event", event: delta });
    expect(state.messages[0]!.parts).toHaveLength(1);
  });

  it("重复的 message.created 不会插入两条", () => {
    const c = created("m4", "user");
    let state = chatReducer(initialChatState, { type: "event", event: c });
    state = chatReducer(state, { type: "event", event: c });
    expect(state.messages).toHaveLength(1);
  });

  it("message.completed 清除流式标记", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m5", "assistant") });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.delta", { sessionId: "s1", messageId: "m5", partId: "p5", kind: "text", delta: "a" }),
    });
    expect(state.streamingId).toBe("m5");

    state = chatReducer(state, {
      type: "event",
      event: ev("message.completed", { sessionId: "s1", messageId: "m5", usage: null }),
    });
    expect(state.streamingId).toBeNull();
  });

  it("error 事件写进 state.error 并停止流式", () => {
    const state = chatReducer(initialChatState, {
      type: "event",
      event: ev("error", { code: "MODEL_UNAVAILABLE", message: "模型挂了", retryable: true }),
    });
    expect(state.error).toBe("模型挂了");
    expect(state.streamingId).toBeNull();
  });

  it("reasoning 片段单独存放，不出现在正文里", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m6", "assistant") });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.delta", { sessionId: "s1", messageId: "m6", partId: "r1", kind: "reasoning", delta: "思考" }),
    });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.delta", { sessionId: "s1", messageId: "m6", partId: "t1", kind: "text", delta: "答案" }),
    });
    expect(messageText(state.messages[0]!)).toBe("答案");
    expect(state.messages[0]!.parts.find((p) => p.kind === "reasoning")?.content).toBe("思考");
  });
});
