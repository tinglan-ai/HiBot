import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatRequest, LlmProvider } from "@hibot/llm";
import { auth, makeHost } from "./helpers.js";

/**
 * 重启恢复的三处真缺陷（审计 2026-11-15）。
 *
 * 1. 跨轮断点压制新一轮的参与者：`journal.listBySession` 只按 agentId 匹配，
 *    第 1 轮挂起的断点会把第 2 轮的同一只 Bot 当成"已由断点接管"记进 completed_ids，
 *    一次模型请求都没发，计划变 done，永远补不回来。
 * 2. 同会话两条已批准断点，启动只恢复一条：第二条撞上 running 的 busy 分支，
 *    只写一句"重启应用会自动重试"，实际要用户再手动重启一次。
 * 3. 会话被断点续跑占住时，群聊计划保留 running 却没有任何进程内触发器：
 *    要等用户下次重启才补跑，期间"正在输入"已灭，界面没有任何解释。
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${what}`);
}

const systemOf = (request: ChatRequest): string =>
  request.messages.find((m) => m.role === "system")?.content ?? "";

async function createAgent(app: ReturnType<typeof makeHost>["app"], name: string): Promise<string> {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name, persona: `你是${name}，说话直接。` }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { agent: { id: string } }).agent.id;
}

async function createGroup(
  app: ReturnType<typeof makeHost>["app"],
  agentId: string,
  participantIds: string[],
): Promise<string> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId, participantIds, title: "恢复群" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { session: { id: string } }).session.id;
}

function makeVictim(): { workspaceRoot: string; target: string } {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "hibot-auditfix-"));
  const target = join(workspaceRoot, "待删.txt");
  writeFileSync(target, "这段内容必须活到用户点头为止", "utf8");
  return { workspaceRoot, target };
}

/** 一次"删掉某个文件"的断点现场：审批 + journal + 工具卡都在库里 */
function seedCheckpoint(
  host: ReturnType<typeof makeHost>,
  input: { sessionId: string; agentId: string | null; target: string; approved: boolean; suffix: string },
): { approvalId: string; messageId: string } {
  const message = host.messages.append({
    sessionId: input.sessionId,
    role: "assistant",
    authorAgentId: input.agentId,
  }).message;
  const part = host.messages.appendPart({
    messageId: message.id,
    kind: "tool_call",
    content: JSON.stringify({ toolName: "delete_path", argsPreview: input.target, status: "running" }),
  });
  const approval = host.approvals.create({
    sessionId: input.sessionId,
    agentId: input.agentId,
    toolName: "delete_path",
    description: `delete_path：${input.target}`,
    reason: "delete_path 会删掉东西，需要你确认",
    argsPreview: input.target,
    argsRaw: JSON.stringify({ path: input.target, recursive: false }),
    fingerprint: `fp-auditfix-${input.suffix}`,
    grantScope: null,
    ttlMs: 60 * 60 * 1000,
  });
  if (input.approved) {
    expect(host.approvals.decide(approval.id, "once")?.status).toBe("approved_once");
  }
  host.journal.create({
    sessionId: input.sessionId,
    agentId: input.agentId,
    messageId: message.id,
    toolPartId: part.id,
    approvalId: approval.id,
    toolCallId: `call-${input.suffix}`,
    toolName: "delete_path",
    arguments: JSON.stringify({ path: input.target, recursive: false }),
    pendingCalls: [],
    chatMessages: [{ role: "user", content: "把这个文件删了" }],
    remainingRounds: 1,
    userText: "把这个文件删了",
    requestedTools: [],
    authorName: "HiBot",
    participants: null,
  });
  return { approvalId: approval.id, messageId: message.id };
}

/** 按系统提示里的身份认人（计划恢复走 runAssistantTurn，系统提示里有名字） */
function recordingProvider(seen: string[], text = "补跑的回复"): LlmProvider {
  return {
    id: "recording",
    async *chat(request: ChatRequest) {
      const system = systemOf(request);
      const name = /你叫「([^」]+)」/u.exec(system)?.[1] ?? "未知";
      seen.push(name);
      yield { type: "text_delta", text };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

describe("跨轮断点不压制新一轮的参与者", () => {
  it("第 1 轮断点未决 + 第 2 轮计划 running：重启后第 2 轮每只都真的发起了模型请求", async () => {
    const { workspaceRoot, target } = makeVictim();
    const first = makeHost({ workspaceRoot });
    const a = await createAgent(first.app, "小蓝");
    const b = await createAgent(first.app, "小周");
    const group = await createGroup(first.app, a, [b]);

    // 第 1 轮：用户问了一句，小蓝卡在等审批（断点未决，用户还没点）
    const round1User = first.messages.append({ sessionId: group, role: "user", clientMessageId: "r1" }).message;
    first.messages.appendPart({ messageId: round1User.id, kind: "text", content: "把那个文件删了" });
    seedCheckpoint(first, { sessionId: group, agentId: a, target, approved: false, suffix: "round1" });

    // 第 2 轮：用户又发了一句，两只都还没回，进程就被杀了
    const round2User = first.messages.append({ sessionId: group, role: "user", clientMessageId: "r2" }).message;
    first.messages.appendPart({ messageId: round2User.id, kind: "text", content: "顺便说一下今天的安排" });
    const plan = first.turnPlans.create({
      sessionId: group,
      userMessageId: round2User.id,
      responderIds: [a, b],
    });
    expect(round2User.seq).toBeGreaterThan(round1User.seq);

    // ---- 重启 ----
    const seen: string[] = [];
    const second = makeHost({ db: first.db, workspaceRoot, provider: recordingProvider(seen) });
    // 等计划真的落 done：消息先写、记账后写，只等消息会在两次写之间断言
    await until(() => second.turnPlans.get(plan.id)?.status === "done", "第 2 轮计划变 done");
    // 第 2 轮的每只都必须真的发过一次模型请求：一次都没发就被记成"由断点接管"是这个 bug 的核心
    expect(seen.toSorted(), "第 2 轮两只都得发起模型请求").toEqual(["小蓝", "小周"].toSorted());
    const planAfter = second.turnPlans.get(plan.id);
    expect(planAfter?.completedIds).toEqual(expect.arrayContaining([a, b]));
    expect(planAfter?.status).toBe("done");
    // 第 1 轮的断点还躺着等用户决定，没有被这一轮吞掉
    expect(second.journal.listBySession(group), "第 1 轮断点保留").toHaveLength(1);
    second.db.close();
  }, 30_000);
});

describe("同会话多条已批准断点在一次启动内串行恢复", () => {
  it("两只 Bot 各有一条已批准断点：一次启动都执行，resume_error 均为 null", async () => {
    const { workspaceRoot, target } = makeVictim();
    const targetB = join(workspaceRoot, "待删B.txt");
    writeFileSync(targetB, "B 的文件", "utf8");
    const first = makeHost({ workspaceRoot });
    const a = await createAgent(first.app, "小蓝");
    const b = await createAgent(first.app, "小周");
    const group = await createGroup(first.app, a, [b]);

    const user = first.messages.append({ sessionId: group, role: "user", clientMessageId: "g-1" }).message;
    first.messages.appendPart({ messageId: user.id, kind: "text", content: "把这两个文件删了" });
    const firstCheckpoint = seedCheckpoint(first, {
      sessionId: group,
      agentId: a,
      target,
      approved: true,
      suffix: "a",
    });
    const secondCheckpoint = seedCheckpoint(first, {
      sessionId: group,
      agentId: b,
      target: targetB,
      approved: true,
      suffix: "b",
    });

    // ---- 重启：两条都是"已批准但没执行" ----
    const seen: string[] = [];
    const second = makeHost({ db: first.db, workspaceRoot, provider: recordingProvider(seen) });

    await until(() => !existsSync(target) && !existsSync(targetB), "两条断点都被执行");
    // 一次启动内两趟都跑完，不需要用户再手动重启一次
    await until(
      () =>
        second.approvals.get(firstCheckpoint.approvalId)?.resumeError === null &&
        second.approvals.get(secondCheckpoint.approvalId)?.resumeError === null,
      "两条审批都没有 resumeError",
    );
    expect(seen, "两只 Bot 的续跑各发过一次模型请求").toHaveLength(2);
    expect(second.journal.listBySession(group), "两条断点都被消费").toHaveLength(0);
    second.db.close();
  }, 30_000);
});

describe("会话被断点续跑占住时，群聊计划在进程内补跑", () => {
  it("断点续跑结束后，被跳过的剩余参与者在同一次启动里被补跑", async () => {
    const { workspaceRoot, target } = makeVictim();
    const first = makeHost({ workspaceRoot });
    const a = await createAgent(first.app, "小蓝");
    const b = await createAgent(first.app, "小周");
    const group = await createGroup(first.app, a, [b]);

    const user = first.messages.append({ sessionId: group, role: "user", clientMessageId: "g-1" }).message;
    first.messages.appendPart({ messageId: user.id, kind: "text", content: "把那个文件删了" });
    seedCheckpoint(first, { sessionId: group, agentId: a, target, approved: true, suffix: "resume" });
    const plan = first.turnPlans.create({
      sessionId: group,
      userMessageId: user.id,
      responderIds: [a, b],
    });

    // ---- 重启：断点先占住会话，计划恢复发现忙就跳过 ----
    const seen: string[] = [];
    const second = makeHost({ db: first.db, workspaceRoot, provider: recordingProvider(seen) });

    await until(() => !existsSync(target), "断点续跑把工具执行掉");
    // 关键：不需要再重启一次，小周在同一进程里被补跑
    await until(
      () =>
        second.messages
          .listBySession(group)
          .some((m) => m.authorAgentId === b && m.parts.some((p) => p.content.length > 0)),
      "小周在同一进程内被补跑",
    );
    expect(second.turnPlans.get(plan.id)?.status).toBe("done");
    second.db.close();
  }, 30_000);
});