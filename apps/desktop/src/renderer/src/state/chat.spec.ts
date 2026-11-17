import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@hibot/protocol";
import type { MessageView } from "../lib/client.js";
import { chatReducer, humanArgs, initialChatState, messageText, parseToolCard } from "./chat.js";

let seq = 0;
function ev<T extends DomainEvent["type"]>(
  type: T,
  payload: Omit<Extract<DomainEvent, { type: T }>, "type" | "seq" | "at">,
  seqAt: number = (seq += 1),
): DomainEvent {
  // 测试 helper：按 type 拼装完整事件。断言收敛在这里，业务测试不写 as。
  // seq 默认自增；测 seq 闸门时要自己编号，才造得出"比水位更旧的帧"。
  return { type, seq: seqAt, at: Date.now(), ...payload } as unknown as DomainEvent;
}

const created = (id: string, role: "user" | "assistant", parts: Array<{ id: string; kind: "text" | "reasoning"; content: string }> = []) =>
  ev("message.created", {
    sessionId: "s1",
    message: {
      id,
      sessionId: "s1",
      role,
      authorAgentId: role === "assistant" ? "a1" : null,
      createdAt: 1,
      parts,
    },
  });

const assistant = (id: string): DomainEvent => created(id, "assistant");

const deltaAt = (id: string, seqAt: number, text: string): DomainEvent =>
  ev(
    "message.part.delta",
    { sessionId: "s1", messageId: id, partId: `p-${id}`, kind: "text", delta: text },
    seqAt,
  );

describe("会话事件折叠", () => {
  it("群聊里保留消息作者，界面才能分出是谁在回话", () => {
    const state = chatReducer(initialChatState, { type: "event", event: assistant("m0") });
    expect(state.messages[0]?.authorAgentId).toBe("a1");
  });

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
    // 顺序要像真流：seq 单调，message.created 一定先于它的 delta。
    // 反过来的话第二条会被 seq 闸门挡掉，验不到"重放不会多建片段"这件事。
    let state = chatReducer(initialChatState, { type: "event", event: created("m3", "assistant") });
    const delta = ev("message.part.delta", {
      sessionId: "s1", messageId: "m3", partId: "p3", kind: "text", delta: "x",
    });
    state = chatReducer(state, { type: "event", event: delta });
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

describe("事件 seq 去重（断线重放）", () => {
  it("同一帧重复到达，正文不翻倍", () => {
    const base = assistant("m20");
    const frame = deltaAt("m20", base.seq + 1, "你");
    let state = chatReducer(initialChatState, { type: "event", event: base });
    state = chatReducer(state, { type: "event", event: frame });
    // 重连后宿主把同一条事件又推一次：seq 没涨，就该整条丢掉
    state = chatReducer(state, { type: "event", event: frame });
    expect(messageText(state.messages[0]!)).toBe("你");
    expect(state.lastSeq).toBe(frame.seq);
  });

  it("比水位更旧的 seq 被丢弃，新 seq 正常应用", () => {
    const base = assistant("m21");
    const fresh = deltaAt("m21", base.seq + 2, "新");
    const stale = deltaAt("m21", base.seq + 1, "旧");
    let state = chatReducer(initialChatState, { type: "event", event: base });
    expect(state.lastSeq).toBe(base.seq);

    state = chatReducer(state, { type: "event", event: fresh });
    expect(messageText(state.messages[0]!)).toBe("新");
    expect(state.lastSeq).toBe(fresh.seq);

    // 乱序到达的旧帧：水位不动，正文也不动
    state = chatReducer(state, { type: "event", event: stale });
    expect(messageText(state.messages[0]!)).toBe("新");
    expect(state.lastSeq).toBe(fresh.seq);
  });

  it("reset 不清水位：切会话后重放的历史帧仍被丢弃", () => {
    const base = assistant("m22");
    const frame = deltaAt("m22", base.seq + 1, "x");
    let state = chatReducer(initialChatState, { type: "event", event: base });
    state = chatReducer(state, { type: "event", event: frame });
    const watermark = state.lastSeq;

    state = chatReducer(state, { type: "reset", messages: [] });
    expect(state.lastSeq).toBe(watermark);

    // 归零的话这条会把 "x" 重新叠上去；不清水位才是安全的
    state = chatReducer(state, { type: "event", event: frame });
    expect(state.lastSeq).toBe(watermark);
    expect(state.messages).toHaveLength(0);
  });

  it("宿主重启（seq 从头计数）时靠 seqReset 归零，否则新纪元的事件全被当成重放", () => {
    const base = assistant("m23");
    const old = deltaAt("m23", base.seq + 100, "旧");
    let state = chatReducer(initialChatState, { type: "event", event: base });
    state = chatReducer(state, { type: "event", event: old });
    expect(state.lastSeq).toBe(base.seq + 100);

    // App 收到 onOpen({ restarted: true }) 后就会带 seqReset 重拉会话
    state = chatReducer(state, { type: "reset", messages: [], seqReset: true });
    expect(state.lastSeq).toBe(0);

    // 新宿主从 seq=1 重新开始，这条必须真的进来
    const fresh = ev(
      "message.created",
      {
        sessionId: "s1",
        message: {
          id: "m24",
          sessionId: "s1",
          role: "assistant",
          authorAgentId: null,
          createdAt: 1,
          parts: [],
        },
      },
      1,
    );
    state = chatReducer(state, { type: "event", event: fresh });
    expect(state.messages).toHaveLength(1);
    expect(state.lastSeq).toBe(1);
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

const view = (id: string): MessageView => ({
  id,
  sessionId: "s1",
  role: "user",
  authorAgentId: null,
  createdAt: 1,
  parts: [{ id: `p-${id}`, kind: "text", content: id }],
});

describe("加载更早（prepend）", () => {
  it("插到最前面并保持顺序，不推进事件水位", () => {
    let state = chatReducer(initialChatState, {
      type: "reset",
      messages: [view("m3"), view("m4")],
    });
    state = { ...state, lastSeq: 42, streamingId: "m4" };

    state = chatReducer(state, { type: "prepend", messages: [view("m1"), view("m2")] });
    expect(state.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    // 历史分页与事件流水位是两条独立进度：翻旧消息不能推进 lastSeq
    expect(state.lastSeq).toBe(42);
    expect(state.streamingId).toBe("m4");
  });

  it("按 id 去重：重试分页不会把同一条消息插两遍", () => {
    let state = chatReducer(initialChatState, {
      type: "reset",
      messages: [view("m2"), view("m3")],
    });
    state = chatReducer(state, { type: "prepend", messages: [view("m1"), view("m2")] });
    expect(state.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(state.messages).toHaveLength(3);
  });

  it("空页是空操作：返回同一个 state，避免无意义重渲染", () => {
    const base = chatReducer(initialChatState, { type: "reset", messages: [view("m1")] });
    expect(chatReducer(base, { type: "prepend", messages: [] })).toBe(base);
    expect(chatReducer(base, { type: "prepend", messages: [view("m1")] })).toBe(base);
  });
});

const requested = (agentName = "小周"): DomainEvent =>
  ev("approval.requested", {
    sessionId: "s1",
    approvalId: "ap1",
    agentName,
    toolName: "run_command",
    description: "运行命令：rmdir /s /q build",
    reason: "这条命令会递归删除，必须确认",
    argsPreview: '{"command":"rmdir /s /q build"}',
    targetPath: null,
    impact: "将在当前工作区 执行命令，可能修改工作区文件或访问网络",
    highRisk: true,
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

  it("审批卡带发起人：群聊里刚弹出来就知道是谁要动手", () => {
    // 以前只有重开会话、重拉待办列表才有名字，而"卡片刚弹出那一刻"才是最需要认人的时候
    const state = chatReducer(initialChatState, { type: "event", event: requested("小周") });
    expect(state.approvals[0]?.agentName).toBe("小周");
  });

  it("事件里没有发起人时退回 null，不编造", () => {
    // 事件流入口虽然按 schema 校验，但这里还喂过升级前录制的事件与手写 fixture：
    // 缺字段时卡片整行不显示，绝不能变成「由「undefined」发起」
    const legacy = { ...(requested() as unknown as Record<string, unknown>) };
    delete legacy["agentName"];
    const state = chatReducer(initialChatState, {
      type: "event",
      event: legacy as unknown as DomainEvent,
    });
    expect(state.approvals).toHaveLength(1);
    expect(state.approvals[0]?.agentName).toBeNull();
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

  it("同一片段重复开始只更新那一张卡，不再加一张（断点续跑 / 事件重放）", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m8", "assistant") });
    const started = ev("tool.call.started", {
      sessionId: "s1",
      messageId: "m8",
      partId: "tc-dup",
      toolName: "delete_path",
      argsPreview: '{"path":"a.txt"}',
    });
    state = chatReducer(state, { type: "event", event: started });
    // 续跑时宿主复用同一个 partId 重新发一次 started
    state = chatReducer(state, { type: "event", event: started });

    expect(state.messages[0]?.parts).toHaveLength(1);
    expect(parseToolCard(state.messages[0]!.parts[0]!.content)?.status).toBe("running");
  });
});

const typing = (agentId: string, active: boolean): DomainEvent =>
  ev("agent.typing", { sessionId: "s1", agentId, active });

describe("正在输入状态", () => {
  it("true 增加、false 移除，同一 agent 重复 true 不叠加", () => {
    let state = chatReducer(initialChatState, { type: "event", event: typing("a1", true) });
    expect(state.typingAgentIds).toEqual(["a1"]);

    // 重连重放同一帧：不能变成两个"小周"在打字
    state = chatReducer(state, { type: "event", event: typing("a1", true) });
    expect(state.typingAgentIds).toEqual(["a1"]);

    state = chatReducer(state, { type: "event", event: typing("a2", true) });
    expect(state.typingAgentIds).toEqual(["a1", "a2"]);

    state = chatReducer(state, { type: "event", event: typing("a1", false) });
    expect(state.typingAgentIds).toEqual(["a2"]);
  });

  it("reset 与界面侧 error 都把指示器清空", () => {
    let state = chatReducer(initialChatState, { type: "event", event: typing("a1", true) });
    state = chatReducer(state, { type: "reset", messages: [] });
    expect(state.typingAgentIds).toEqual([]);

    state = chatReducer(state, { type: "event", event: typing("a1", true) });
    state = chatReducer(state, { type: "error", message: "连接已断开" });
    expect(state.typingAgentIds).toEqual([]);
  });

  it("重连只清掉「连接」那条错误，不顺手擦掉别的失败", () => {
    // 库写不进去、网关报错与连接无关：重连成功不能替它们"消失"
    let state = chatReducer(initialChatState, { type: "error", message: "database is locked" });
    state = chatReducer(state, { type: "clear_error_if", message: "连接已断开" });
    expect(state.error).toBe("database is locked");

    state = chatReducer(state, { type: "error", message: "连接已断开" });
    state = chatReducer(state, { type: "clear_error_if", message: "连接已断开" });
    expect(state.error).toBeNull();
  });

  it("message.completed 按消息作者兜底清理，漏了 false 帧也不会常驻", () => {
    let state = chatReducer(initialChatState, { type: "event", event: assistant("m30") });
    state = chatReducer(state, { type: "event", event: typing("a1", true) });
    state = chatReducer(state, { type: "event", event: typing("a2", true) });

    state = chatReducer(state, {
      type: "event",
      event: ev("message.completed", { sessionId: "s1", messageId: "m30", usage: null }),
    });
    // 只清这条消息的作者 a1，另一个人还在打
    expect(state.typingAgentIds).toEqual(["a2"]);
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
