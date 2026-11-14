import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@hibot/protocol";
import { chatReducer, humanArgs, initialChatState, messageText, parseToolCard } from "./chat.js";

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

  it("切回流式中的会话时恢复光标", () => {
    // 重拉的历史里没有"还在写"这个标记，只能靠这个 action 补回来
    const state = chatReducer(initialChatState, { type: "streaming", messageId: "m9" });
    expect(state.streamingId).toBe("m9");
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

const errored = (): DomainEvent =>
  ev("error", { code: "MODEL_UNAVAILABLE", message: "模型挂了", retryable: true });

describe("错误的出场与退场", () => {
  it("新消息到达时清掉旧报错", () => {
    let state = chatReducer(initialChatState, { type: "event", event: errored() });
    expect(state.error).toBe("模型挂了");
    state = chatReducer(state, {
      type: "event",
      event: created("m10", "user", [{ id: "p10", kind: "text", content: "再试一次" }]),
    });
    expect(state.error).toBeNull();
  });

  it("回合正常收尾时也清掉旧报错", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m11", "assistant") });
    // 旧报错还挂在 state 上（比如上一次断流留下的）
    state = { ...state, error: "连接已断开" };
    state = chatReducer(state, {
      type: "event",
      event: ev("message.completed", { sessionId: "s1", messageId: "m11", usage: null }),
    });
    expect(state.error).toBeNull();
  });

  it("界面侧的失败要停掉流式光标，别让半截回复一直闪", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m12", "assistant") });
    state = chatReducer(state, { type: "streaming", messageId: "m12" });
    expect(state.streamingId).toBe("m12");
    state = chatReducer(state, { type: "error", message: "连接已断开" });
    expect(state.streamingId).toBeNull();
    expect(state.error).toBe("连接已断开");
  });
});

const requested = (): DomainEvent =>
  ev("approval.requested", {
    sessionId: "s1",
    approvalId: "ap1",
    toolName: "run_command",
    description: "运行命令：rmdir /s /q build",
    reason: "这条命令会递归删除，必须确认",
    argsPreview: '{"command":"rmdir /s /q build"}',
    grantScope: null,
    expiresAt: 999,
  });

describe("审批与工具卡", () => {
  it("审批请求进 state，重复到达不会重复插入", () => {
    let state = chatReducer(initialChatState, { type: "event", event: requested() });
    state = chatReducer(state, { type: "event", event: requested() });
    expect(state.approvals).toHaveLength(1);
    expect(state.approvals[0]?.description).toContain("rmdir");
  });

  it("审批有结果后卡片消失", () => {
    let state = chatReducer(initialChatState, { type: "event", event: requested() });
    state = chatReducer(state, {
      type: "event",
      event: ev("approval.resolved", { sessionId: "s1", approvalId: "ap1", decision: "deny" }),
    });
    expect(state.approvals).toHaveLength(0);
  });

  it("点击后乐观移除，赶在服务端回应之前", () => {
    let state = chatReducer(initialChatState, { type: "event", event: requested() });
    state = chatReducer(state, { type: "approval_decided", approvalId: "ap1" });
    expect(state.approvals).toHaveLength(0);
  });

  it("工具卡先运行时后终态，参数预览不丢", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m7", "assistant") });
    state = chatReducer(state, {
      type: "event",
      event: ev("tool.call.started", {
        sessionId: "s1",
        messageId: "m7",
        partId: "tc1",
        toolName: "run_command",
        argsPreview: '{"command":"echo hi"}',
      }),
    });
    expect(parseToolCard(state.messages[0]!.parts[0]!.content)?.status).toBe("running");

    state = chatReducer(state, {
      type: "event",
      event: ev("tool.call.finished", {
        sessionId: "s1",
        messageId: "m7",
        partId: "tc1",
        toolName: "run_command",
        status: "denied",
        summary: "用户拒绝了",
        truncated: false,
      }),
    });
    const card = parseToolCard(state.messages[0]!.parts[0]!.content);
    expect(card?.status).toBe("denied");
    expect(card?.summary).toBe("用户拒绝了");
    expect(card?.argsPreview).toContain("echo hi");
  });
});
describe("工具卡参数给人看", () => {
  it("命令直接摊开，不显示 JSON 外壳", () => {
    expect(humanArgs('{"command":"rmdir /s /q build"}')).toBe("rmdir /s /q build");
  });

  it("路径参数同样摊开", () => {
    expect(humanArgs('{"path":"notes/a.md","limit":50}')).toBe("notes/a.md");
  });

  it("其它参数按键值对显示", () => {
    expect(humanArgs('{"depth":2,"limit":10}')).toBe("depth=2  limit=10");
  });

  it("预览被截断成非法 JSON 时原样返回，不猜", () => {
    expect(humanArgs('{"command":"rm -rf bu')).toBe('{"command":"rm -rf bu');
  });
});
