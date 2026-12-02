import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@hibot/protocol";
import type { MessageView } from "../lib/client.js";
import type { OutboxItem } from "../lib/outbox.js";
import {
  chatReducer,
  humanArgs,
  initialChatState,
  messageText,
  parseToolCard,
  pendingMessages,
  PENDING_STATUS_LABEL,
  type PendingMessage,
} from "./chat.js";
import { PendingRow } from "../features/chat/components/message-row.js";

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

  it("空参数给空串，标题只留动词", () => {
    // list_windows 没有参数：卡片标题该是「看窗口」，不是「看窗口 · {}」
    expect(humanArgs("{}")).toBe("");
  });
});

/** 一条排队中的消息。id 与 text 同源，断言"哪一条"时不用再对照一张表 */
function queued(n: number, sessionId = "s1"): OutboxItem {
  return { clientMessageId: `id-${n}`, sessionId, text: `第 ${n} 句` };
}

const at = (ids: Record<string, number>): ReadonlyMap<string, number> => new Map(Object.entries(ids));

describe("待发消息（排队中的话）", () => {
  it("顺序与入队顺序一致，默认都是「待发送」", () => {
    const rows = pendingMessages([queued(1), queued(2), queued(3)], {
      sessionId: "s1",
      enqueuedAt: at({ "id-1": 100, "id-2": 200, "id-3": 300 }),
    });
    expect(rows.map((r) => r.text)).toEqual(["第 1 句", "第 2 句", "第 3 句"]);
    expect(rows.map((r) => r.status)).toEqual(["queued", "queued", "queued"]);
    // 时间是入队那一刻，不是渲染这一刻
    expect(rows.map((r) => r.createdAt)).toEqual([100, 200, 300]);
  });

  it("只给当前会话的：在 A 里排的话不能出现在 B 的消息流里", () => {
    const rows = pendingMessages([queued(1, "sA"), queued(2, "sB"), queued(3, "sA")], {
      sessionId: "sA",
      enqueuedAt: new Map(),
    });
    expect(rows.map((r) => r.id)).toEqual(["id-1", "id-3"]);
  });

  it("还没选中会话时一条都不画：没有落点的气泡会让人以为发错了地方", () => {
    expect(pendingMessages([queued(1)], { sessionId: null, enqueuedAt: new Map() })).toEqual([]);
  });

  it("队首在飞时标「正在发送…」，其余仍是「待发送」", () => {
    const rows = pendingMessages([queued(1), queued(2)], {
      sessionId: "s1",
      enqueuedAt: new Map(),
      // 队列逐条发：在飞的那条永远是队首
      sendingId: "id-1",
    });
    expect(rows.map((r) => r.status)).toEqual(["sending", "queued"]);
    // 徽标上的字也对得上（状态是给程序看的，字是给用户看的）
    expect(PENDING_STATUS_LABEL[rows[0]?.status ?? "queued"]).toBe("正在发送…");
  });

  it("失败那条标「发送失败」，而且压过「在飞」", () => {
    const rows = pendingMessages([queued(1), queued(2)], {
      sessionId: "s1",
      enqueuedAt: new Map(),
      sendingId: "id-1",
      failedId: "id-1",
    });
    expect(rows[0]?.status).toBe("failed");
    expect(PENDING_STATUS_LABEL[rows[0]?.status ?? "queued"]).toBe("发送失败");
    // 剩下那条不该跟着变成失败：它是被"逐条发、失败即停"留在队里的，还没轮到它
    expect(rows[1]?.status).toBe("queued");
  });

  it("拿不到入队时刻就给 null：界面不显示时间，也不编一个「刚才」", () => {
    const rows = pendingMessages([queued(1)], { sessionId: "s1", enqueuedAt: new Map() });
    expect(rows[0]?.createdAt).toBeNull();
  });

  it("行 id 用幂等键：与库里消息的 id 不会撞，重渲染也不变", () => {
    const rows = pendingMessages([queued(7)], { sessionId: "s1", enqueuedAt: new Map() });
    expect(rows[0]?.id).toBe("id-7");
  });
});

describe("宿主的定稿结论", () => {
  it("message.part.completed 改片段类型：工具轮里的旁白从正文挪进思考过程", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m40", "assistant") });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.delta", {
        sessionId: "s1",
        messageId: "m40",
        partId: "p40",
        kind: "text",
        delta: "I'll read the file first.",
      }),
    });
    // 流式时只能按 text 发出去：那会儿还不知道模型要调工具
    expect(messageText(state.messages[0]!)).toBe("I'll read the file first.");

    state = chatReducer(state, {
      type: "event",
      event: ev("message.part.completed", { sessionId: "s1", messageId: "m40", partId: "p40", kind: "reasoning" }),
    });
    // 定稿成 reasoning：正文干净，那句话进「思考过程」
    expect(messageText(state.messages[0]!)).toBe("");
    expect(state.messages[0]?.parts[0]?.kind).toBe("reasoning");
  });

  it("message.completed 的 truncated 只标那一条", () => {
    let state = chatReducer(initialChatState, { type: "event", event: created("m41", "assistant") });
    state = chatReducer(state, { type: "event", event: created("m42", "assistant") });
    state = chatReducer(state, {
      type: "event",
      event: ev("message.completed", { sessionId: "s1", messageId: "m41", usage: null, truncated: true }),
    });
    expect(state.messages.find((m) => m.id === "m41")?.truncated).toBe(true);
    expect(state.messages.find((m) => m.id === "m42")?.truncated).toBeUndefined();
  });
});

/** 2026-01-02 09:05 本地时间：气泡上的时间是"几点说的"，按本地时钟显示 */
const QUEUED_AT = new Date(2026, 0, 2, 9, 5).getTime();

/** 画一条待发气泡。createdAt 默认给一个具体时刻，专门测"没有时刻"时传 null */
const renderPending = (
  status: PendingMessage["status"],
  createdAt: number | null = QUEUED_AT,
): string =>
  renderToStaticMarkup(
    createElement(PendingRow, {
      pending: { id: "id-1", text: "断网时写的这句", createdAt, status },
      onFocusError: () => undefined,
    }),
  );

describe("待发气泡的渲染", () => {
  it("带状态徽标与入队时刻，正文就是那句话", () => {
    const html = renderPending("queued");
    expect(html).toContain("待发送");
    expect(html).toContain("断网时写的这句");
    expect(html).toContain("09:05");
    // 状态也写给机器看：E2E 靠它断言顺序与状态，不用解析中文文案
    expect(html).toContain('data-pending-status="queued"');
  });

  it("正在发的那条写「正在发送…」", () => {
    expect(renderPending("sending")).toContain("正在发送…");
  });

  it("失败那条是一颗真按钮：键盘也够得到，点了去看错误条", () => {
    const html = renderPending("failed");
    expect(html).toContain("发送失败");
    // 只有失败这条可点：其余几条点下去没有任何事发生，做成按钮只会骗人去点
    expect(html).toContain("<button");
    expect(html).toContain('data-testid="pending-text"');
    // 可访问名字里要有"没发出去"：正文只是那句话本身，读屏听不出这里出了事、也听不出点它会怎样
    expect(html).toContain("没发出去，点一下看原因");
  });

  it("发出去了的一条（queued/sending）不可点", () => {
    expect(renderPending("queued")).not.toContain("<button");
    expect(renderPending("sending")).not.toContain("<button");
  });

  it("拿不到入队时刻就不画时间，不编一个「刚才」", () => {
    const html = renderPending("queued", null);
    expect(html).not.toContain("<time");
  });
});

describe("message.part.updated 实时替换", () => {
  it("已知 partId 全量替换 content 并推进 lastSeq", () => {
    const baseState = chatReducer(initialChatState, {
      type: "reset",
      messages: [
        {
          id: "m1",
          sessionId: "s1",
          role: "assistant",
          authorAgentId: "a1",
          delegation: null,
          createdAt: 1000,
          parts: [{ id: "p1", kind: "compaction", content: '{"summary":"旧摘要","foldedCount":3}' }],
        },
      ],
    });
    const next = chatReducer(baseState, {
      type: "event",
      event: {
        type: "message.part.updated",
        seq: 12,
        at: 2000,
        sessionId: "s1",
        messageId: "m1",
        partId: "p1",
        kind: "compaction",
        content: '{"summary":"旧摘要","foldedCount":3,"superseded":true}',
      },
    });
    expect(next.lastSeq).toBe(12);
    expect(next.messages[0]?.parts[0]?.content).toContain('"superseded":true');
  });

  it("未知 partId 忽略，不改消息且不推进 lastSeq", () => {
    const baseState = chatReducer(initialChatState, {
      type: "reset",
      messages: [
        {
          id: "m1",
          sessionId: "s1",
          role: "assistant",
          authorAgentId: "a1",
          delegation: null,
          createdAt: 1000,
          parts: [{ id: "p1", kind: "text", content: "原文" }],
        },
      ],
    });
    const next = chatReducer(baseState, {
      type: "event",
      event: {
        type: "message.part.updated",
        seq: 15,
        at: 2000,
        sessionId: "s1",
        messageId: "m1",
        partId: "p-missing",
        kind: "compaction",
        content: '{"summary":"不存在"}',
      },
    });
    expect(next).toBe(baseState);
    expect(next.lastSeq).toBe(0);
    expect(next.messages[0]?.parts[0]?.content).toBe("原文");
  });
});


