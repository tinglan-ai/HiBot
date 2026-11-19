import { describe, expect, it } from "vitest";
import type { JournalRow } from "@hibot/store";
import type { PermissionTier } from "@hibot/tools";
import type { EventBus } from "../src/events.js";
import { createRecovery, type RecoveryDeps } from "../src/recovery.js";
import type { ApprovalDecision, AssistantTurnInput, ResumeTurnInput, RunTurnDeps } from "../src/turn.js";
import { makeHost } from "./helpers.js";

/**
 * recovery.ts 的行为契约。
 *
 * 这些用例直接调模块、注入假 resumeTurn / 假 runAssistantTurn，不经过 HTTP：
 * 恢复这块改过六次、修过六处缺陷，真正要守住的是「谁在什么条件下被跑了几次」，
 * 用一个能计数的假回合比搭一个假网关更直接，也不受时序影响。
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 恢复是「接口之外异步发生」的事：链尾与并发闸没有 Promise 可直接 await 时用它等。 */
async function until(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error(`等待超时：${what}`);
}

type Host = ReturnType<typeof makeHost>;

interface Harness {
  deps: RecoveryDeps;
  recovery: ReturnType<typeof createRecovery>;
  events: Array<Record<string, unknown> & { type: string }>;
  resumeCalls: Array<{ row: JournalRow; decision: ApprovalDecision; input: ResumeTurnInput; tier: string }>;
  turnCalls: Array<{ agentId: string | null; input: AssistantTurnInput; tier: string }>;
}

/**
 * 一套可单测的恢复引擎：仓储是真的（临时 sqlite），回合是假的。
 *
 * 四个运行时 Map 由用例自己造：这正是「依赖注入而不是闭包抓取」的意义——
 * 每个用例一份干净的串行链，断言不会互相污染。
 */
function harness(host: Host, overrides: Partial<RecoveryDeps> = {}): Harness {
  const events: Harness["events"] = [];
  const resumeCalls: Harness["resumeCalls"] = [];
  const turnCalls: Harness["turnCalls"] = [];
  const bus: EventBus = {
    emit(event) {
      events.push(event);
      return 0;
    },
    subscribe: () => () => {},
    lastSeq: () => 0,
    size: () => 0,
    closeAll: () => {},
  };
  const deps: RecoveryDeps = {
    journal: host.journal,
    approvals: host.approvals,
    turnPlans: host.turnPlans,
    messages: host.messages,
    sessions: host.sessions,
    agents: host.agents,
    bus,
    logger: host.logger,
    // 假回合不会读它，这份依赖只是签名占位
    turnDeps: (tier) => ({ tier }) as unknown as RunTurnDeps,
    runAssistantTurn: async (turnDeps, input) => {
      turnCalls.push({ agentId: input.authorAgentId, input, tier: String(turnDeps.tier) });
      return { assistantMessageId: "recovered", failed: false };
    },
    resumeTurn: async (turnDeps, row, decision, input) => {
      resumeCalls.push({ row, decision, input, tier: String(turnDeps.tier) });
      // 真续跑在工具执行完之后删断点：不删的话计划会认为这只 Bot 还在等用户
      host.journal.delete(row.id);
      return { assistantMessageId: "resumed" };
    },
    pickModel: () => ({ provider: { id: "fake" } as never, model: "mock-model" }),
    findLiveSession: (id) => host.sessions.get(id),
    tierFor: () => "workspace",
    systemPromptFor: (agent) => `你叫「${agent.name}」。`,
    running: new Map(),
    resuming: new Map(),
    sessionRecoveryChains: new Map(),
    planPumps: new Map(),
    ...overrides,
  };
  // 同一份对象交给引擎：createRecovery 在创建时取依赖，创建后再改 deps 不会被看见
  return { deps, recovery: createRecovery(deps), events, resumeCalls, turnCalls };
}

/** 一条 assistant 消息 + 一个工具片段：断点必须指着真实存在的消息与片段 */
function seedAssistant(host: Host, sessionId: string, agentId: string): { messageId: string; partId: string } {
  const message = host.messages.append({ sessionId, role: "assistant", authorAgentId: agentId }).message;
  const part = host.messages.appendPart({
    messageId: message.id,
    kind: "tool_call",
    content: JSON.stringify({ toolName: "delete_path", argsPreview: "demo.txt", status: "running" }),
  });
  return { messageId: message.id, partId: part.id };
}

/** 造一份「审批已批准、断点还在」的现场：这正是重启后要续跑的那种行 */
function seedApprovedCheckpoint(
  host: Host,
  input: { sessionId: string; agentId: string; messageId: string; partId: string; approved?: boolean },
): { approvalId: string; row: JournalRow } {
  const approval = host.approvals.create({
    sessionId: input.sessionId,
    agentId: input.agentId,
    toolName: "delete_path",
    description: "delete_path：demo.txt",
    reason: "delete_path 会删掉东西，需要你确认",
    argsPreview: "demo.txt",
    argsRaw: JSON.stringify({ path: "demo.txt", recursive: false }),
    fingerprint: `fp-${input.agentId}-${Date.now()}-${Math.random()}`,
    grantScope: null,
    ttlMs: 60 * 60 * 1000,
  });
  // approved:false = 上一轮留下的、还停在等用户决定的审批（断点保留，但不该被续跑）
  if (input.approved !== false) host.approvals.decide(approval.id, "once");
  const row = host.journal.create({
    sessionId: input.sessionId,
    agentId: input.agentId,
    messageId: input.messageId,
    toolPartId: input.partId,
    approvalId: approval.id,
    toolCallId: "call-1",
    toolName: "delete_path",
    arguments: JSON.stringify({ path: "demo.txt", recursive: false }),
    pendingCalls: [],
    chatMessages: [{ role: "user", content: "把那个文件删了" }],
    remainingRounds: 1,
    userText: "把那个文件删了",
    requestedTools: [],
    authorName: "小蓝",
    participants: null,
  });
  return { approvalId: approval.id, row };
}

describe("断点续跑", () => {
  it("正常一趟：跑完清红字、打字灯先亮后灭、回合计划认账", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const seeded = seedAssistant(host, session.id, agent);
    const { approvalId } = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...seeded });
    const user = host.messages.append({ sessionId: session.id, role: "user" }).message;
    host.messages.appendPart({ messageId: user.id, kind: "text", content: "把那个文件删了" });
    const plan = host.turnPlans.create({ sessionId: session.id, userMessageId: user.id, responderIds: [agent] });

    const h = harness(host);
    h.recovery.recoverApprovedCheckpoints(session.id);
    // 同会话的恢复排进了一条链：等链尾就是等这一趟真的跑完
    const chain = h.deps.sessionRecoveryChains.get(session.id);
    expect(chain, "恢复扫描要把会话排进恢复链").toBeDefined();
    await chain;

    expect(h.resumeCalls.map((call) => call.row.approvalId), "这条断点续跑恰好一趟").toEqual([approvalId]);
    expect(h.resumeCalls[0]?.decision, "决定照旧由调用方透传").toBe("once");
    expect(h.resumeCalls[0]?.input.model, "续跑用重新解析出来的模型").toBe("mock-model");
    expect(
      h.events.filter((event) => event.type === "agent.typing").map((event) => event.active),
      "续跑先亮灯再灭灯",
    ).toEqual([true, false]);
    expect(h.events.filter((event) => event.type === "agent.typing")[0]?.agentId).toBe(agent);
    expect(host.approvals.get(approvalId)?.resumeError, "跑通了就把上一次的红字清掉").toBeNull();
    expect(host.turnPlans.get(plan.id)?.completedIds, "断点跑完，计划必须认这笔账").toEqual([agent]);
    expect(host.turnPlans.get(plan.id)?.status).toBe("done");
    expect(h.deps.running.size, "收尾把运行时状态清干净").toBe(0);
    expect(h.deps.resuming.size).toBe(0);
    expect(h.deps.sessionRecoveryChains.size).toBe(0);
    expect(h.deps.planPumps.size).toBe(0);
  });

  it("失败：原因落库、发 RESUME_FAILED、计划不记账", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const seeded = seedAssistant(host, session.id, agent);
    const { approvalId } = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...seeded });
    let calls = 0;
    const h = harness(host, {
      resumeTurn: async () => {
        calls += 1;
        throw new Error("网关没了：boom");
      },
    });
    h.recovery.recoverApprovedCheckpoints(session.id);
    await h.deps.sessionRecoveryChains.get(session.id);

    expect(calls).toBe(1);
    expect(host.approvals.get(approvalId)?.resumeError, "失败原因必须落库，用户才知道没执行").toBe(
      "网关没了：boom",
    );
    const errors = h.events.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("RESUME_FAILED");
    expect(String(errors[0]?.message)).toContain("接上那段对话时出错了：网关没了：boom");
    // 断点留着：这一趟抛错不等于操作执行过了，下次重启/下一轮还能接着跑
    expect(host.journal.listBySession(session.id), "失败不消费断点").toHaveLength(1);
    expect(h.deps.running.size).toBe(0);
    expect(h.deps.resuming.size).toBe(0);
  });

  it("重复触发：同一个审批只开一趟，后来的调用复用它", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const seeded = seedAssistant(host, session.id, agent);
    const { row } = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...seeded });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const h = harness(host, {
      resumeTurn: async () => {
        calls += 1;
        await gate;
        return { assistantMessageId: "resumed" };
      },
    });

    const first = h.recovery.resumeApproval(row, "once");
    // 审批决定接口与启动扫描可能同时到：第二个必须拿到同一趟
    const second = h.recovery.resumeApproval(row, "once");
    h.recovery.recoverApprovedCheckpoints(session.id);
    if (!first.ok || !second.ok) throw new Error("两趟都该返回 ok:true");
    expect(second.done, "后来的调用复用同一趟").toBe(first.done);
    expect(h.deps.resuming.get(row.approvalId)).toBe(first.done);

    release();
    await first.done;
    await h.deps.sessionRecoveryChains.get(session.id);
    expect(calls, "同一个审批只跑一遍").toBe(1);
    expect(h.deps.resuming.size).toBe(0);
    expect(h.deps.running.size).toBe(0);
  });

  it("接不上的断点：保留断点、把原因写进审批，不假装成功", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const seeded = seedAssistant(host, session.id, agent);
    const { approvalId, row } = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...seeded });

    const h = harness(host, { pickModel: () => null });
    expect(h.recovery.resumeBlocker(row), "没配模型 = 接不上，不是忙").toBe("not_resumable");
    h.recovery.recoverApprovedCheckpoints(session.id);
    await h.deps.sessionRecoveryChains.get(session.id);

    expect(h.resumeCalls).toHaveLength(0);
    expect(host.approvals.get(approvalId)?.resumeError, "原因要如实告诉用户").toContain("操作已批准但没能执行");
    expect(host.journal.get(row.id), "断点不能删：用户修好网关后重启还能接上").toBeDefined();
  });
});

describe("按会话排队", () => {
  it("同会话两条断点：按创建顺序一条跑完再起下一条，不并发", async () => {
    const host = makeHost();
    const blue = host.agents.create({ name: "小蓝" }).id;
    const zhou = host.agents.create({ name: "小周" }).id;
    const session = host.sessions.create({ agentId: blue, participantIds: [zhou] });
    const firstSeed = seedAssistant(host, session.id, blue);
    const firstRow = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: blue, ...firstSeed });
    // listBySession 按 created_at 升序：同一毫秒的两条断点顺序不确定，先把时钟挪开
    await sleep(3);
    const secondSeed = seedAssistant(host, session.id, zhou);
    const secondRow = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: zhou, ...secondSeed });

    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const h = harness(host, {
      resumeTurn: async (_turnDeps, row) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(row.approvalId);
        // 真并发了才会有第二趟在这里同时持着 active
        await sleep(5);
        active -= 1;
        return { assistantMessageId: "resumed" };
      },
    });
    h.recovery.recoverApprovedCheckpoints(session.id);
    await h.deps.sessionRecoveryChains.get(session.id);

    expect(order, "按断点创建顺序一条一条跑").toEqual([firstRow.approvalId, secondRow.approvalId]);
    expect(maxActive, "同会话绝不并发续跑").toBe(1);
    expect(h.deps.resuming.size).toBe(0);
  });

  it("会话被别的回合占着：先记一句，等它结束再触发就自动补上", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const seeded = seedAssistant(host, session.id, agent);
    const { approvalId, row } = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...seeded });

    const h = harness(host);
    h.deps.running.set(session.id, new AbortController());
    expect(h.recovery.resumeBlocker(row), "有回合在跑就是忙").toBe("busy");

    h.recovery.recoverApprovedCheckpoints(session.id);
    await h.deps.sessionRecoveryChains.get(session.id);
    expect(h.resumeCalls, "忙的时候绝不能抢同一条消息流").toHaveLength(0);
    expect(host.approvals.get(approvalId)?.resumeError).toContain("还在回复另一条消息");
    expect(host.approvals.get(approvalId)?.resumeError).toContain("自动重试");

    // 那一轮收尾会再触发一次恢复（发消息路由的 finally），用户不需要重启
    h.deps.running.delete(session.id);
    h.recovery.recoverApprovedCheckpoints(session.id);
    await h.deps.sessionRecoveryChains.get(session.id);
    expect(h.resumeCalls.map((call) => call.row.approvalId)).toEqual([approvalId]);
    expect(host.approvals.get(approvalId)?.resumeError, "跑上了就把那句红字清掉").toBeNull();
    expect(h.deps.running.size, "收尾只删自己那个控制器").toBe(0);
  });

  it("同会话的恢复串成一条链：后来的扫描排队，不跟第一趟同时开跑", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const seeded = seedAssistant(host, session.id, agent);
    const { approvalId } = seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...seeded });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let liveCalls = 0;
    let calls = 0;
    const h = harness(host, {
      // 每次扫描都会按断点判一次"会话还活着没有"：用它当"这一趟扫到了哪里"的探针
      findLiveSession: (id) => {
        liveCalls += 1;
        return host.sessions.get(id);
      },
      resumeTurn: async (_turnDeps, row) => {
        calls += 1;
        await gate;
        host.journal.delete(row.id);
        return { assistantMessageId: "resumed" };
      },
    });

    h.recovery.recoverApprovedCheckpoints(session.id);
    const afterFirstScan = liveCalls;
    expect(afterFirstScan, "第一趟已经扫到断点、正在续跑").toBeGreaterThan(0);
    // 回合收尾会再触发一次恢复：外层筛选照旧同步跑一次（+1），但恢复链体必须排队
    h.recovery.recoverApprovedCheckpoints(session.id);
    expect(liveCalls, "第二次扫描只做了外层筛选，没有进入恢复链").toBe(afterFirstScan + 1);

    release();
    await h.deps.sessionRecoveryChains.get(session.id);
    expect(calls, "断点只续跑一趟").toBe(1);
    expect(host.approvals.get(approvalId)?.resumeError, "排队的扫描不该写一句忙").toBeNull();
  });
});

describe("回合计划补跑", () => {
  it("只补跑还没开口的参与者", async () => {
    const host = makeHost();
    const blue = host.agents.create({ name: "小蓝" }).id;
    const zhou = host.agents.create({ name: "小周" }).id;
    const session = host.sessions.create({ agentId: blue, participantIds: [zhou] });
    const user = host.messages.append({ sessionId: session.id, role: "user" }).message;
    host.messages.appendPart({ messageId: user.id, kind: "text", content: "两个人都说说" });
    const plan = host.turnPlans.create({ sessionId: session.id, userMessageId: user.id, responderIds: [blue, zhou] });
    // 小蓝已经答完了：重启绝不能让它再答一遍（重复发言 + 重复烧钱）
    host.turnPlans.markCompleted(plan.id, blue);

    const h = harness(host);
    h.recovery.recoverTurnPlans();
    const chain = h.deps.sessionRecoveryChains.get(session.id);
    expect(chain, "计划恢复也走同一条按会话排队的链").toBeDefined();
    await chain;
    await until(() => h.deps.planPumps.size === 0, "补跑收尾");

    expect(h.turnCalls.map((call) => call.agentId), "只补小周").toEqual([zhou]);
    expect(h.turnCalls[0]?.input.historyUpToSeq, "只看到本轮用户消息之前的历史").toBe(user.seq);
    expect(h.turnCalls[0]?.input.groupParticipants).toEqual([
      { id: blue, name: "小蓝" },
      { id: zhou, name: "小周" },
    ]);
    expect(h.turnCalls[0]?.input.systemPrompt).toContain(`你叫「小周」`);
    expect(h.turnCalls[0]?.input.systemPrompt, "补跑也要带群聊提示").toContain("【群聊】");
    expect(h.turnCalls[0]?.tier, "档位算好之后才交给回合").toBe("workspace");
    expect(host.turnPlans.get(plan.id)?.completedIds).toEqual([blue, zhou]);
    expect(host.turnPlans.get(plan.id)?.status).toBe("done");
  });

  it("停在审批断点上的参与者按「由断点接管」记账，更早的断点不算", async () => {
    const host = makeHost();
    const blue = host.agents.create({ name: "小蓝" }).id;
    const zhou = host.agents.create({ name: "小周" }).id;
    const session = host.sessions.create({ agentId: blue, participantIds: [zhou] });

    // 上一轮留下的旧断点（消息 seq 在本轮用户消息之前，且还停在等用户决定）：
    // 不能因此把小蓝当成「已由断点接管」，否则它这一轮一次都没开口、计划却变 done
    const oldSeed = seedAssistant(host, session.id, blue);
    seedApprovedCheckpoint(host, { sessionId: session.id, agentId: blue, approved: false, ...oldSeed });

    const user = host.messages.append({ sessionId: session.id, role: "user" }).message;
    host.messages.appendPart({ messageId: user.id, kind: "text", content: "两个人都说说" });
    const plan = host.turnPlans.create({ sessionId: session.id, userMessageId: user.id, responderIds: [blue, zhou] });
    // 本轮之内产生的断点（小周停在审批上）：计划该把它记成完成，由 journal 负责续跑
    const newSeed = seedAssistant(host, session.id, zhou);
    seedApprovedCheckpoint(host, { sessionId: session.id, agentId: zhou, ...newSeed });

    const h = harness(host);
    h.recovery.recoverTurnPlans();
    await h.deps.sessionRecoveryChains.get(session.id);
    await until(() => h.deps.planPumps.size === 0, "补跑收尾");

    expect(h.turnCalls.map((call) => call.agentId), "只跑小蓝；小周等用户点审批").toEqual([blue]);
    const after = host.turnPlans.get(plan.id);
    expect(after?.completedIds, "小周由断点接管，但计划也要记成完成").toContain(zhou);
    expect(after?.completedIds).toContain(blue);
    expect(after?.status).toBe("done");
  });
});

describe("档位现算", () => {
  it("宿主改了全局档位，下一趟续跑就按新档走（tierFor 不是启动快照）", async () => {
    const host = makeHost();
    const agent = host.agents.create({ name: "小蓝" }).id;
    const session = host.sessions.create({ agentId: agent });
    const firstSeed = seedAssistant(host, session.id, agent);
    seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...firstSeed });
    // listBySession 按 created_at 升序：同一毫秒的两条断点顺序不确定，先把时钟挪开
    await sleep(3);
    const secondSeed = seedAssistant(host, session.id, agent);
    seedApprovedCheckpoint(host, { sessionId: session.id, agentId: agent, ...secondSeed });

    /**
     * 全局档位在宿主那边是**活的**（设置 → 权限改完当场生效），所以恢复只能每次现问。
     *
     * 这条守的是接缝而不是某个分支：如果哪一天把 tierFor 的结果在创建时存下来，
     * "改完档位不用重启"在恢复这条路上就悄悄失效了——界面说改了，续跑还按旧档。
     */
    let globalTier: PermissionTier = "workspace";
    const tiers: string[] = [];
    const h = harness(host, {
      tierFor: () => globalTier,
      resumeTurn: async (turnDeps, row) => {
        tiers.push(String(turnDeps.tier));
        // 第一趟跑完时用户把档位改严：第二趟必须按新档跑
        globalTier = "readonly";
        host.journal.delete(row.id);
        return { assistantMessageId: "resumed" };
      },
    });
    h.recovery.recoverApprovedCheckpoints(session.id);
    await h.deps.sessionRecoveryChains.get(session.id);

    expect(tiers, "两趟各按当下的档位跑").toEqual(["workspace", "readonly"]);
  });
});
