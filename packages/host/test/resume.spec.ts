import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRequest, LlmEvent, LlmProvider } from "@hibot/llm";
import { describe, expect, it } from "vitest";
import {
  auth,
  createSession,
  makeHost,
  scriptedProvider,
  slowProvider,
  textEvents,
  toolCallEvents,
  waitForEvent,
} from "./helpers.js";

/**
 * 审批挂起与恢复（HIB-064）。
 *
 * 这些用例都在模拟"宿主进程被杀掉、用户重启应用"：第一个 app 的回合停在
 * awaitApproval 上（跟真实进程一样，那个 Promise 再也不会有人唤醒），
 * 第二个 app 读同一份库启动。区分真假续跑只有一个标准——
 * 批准之后工具真的执行了，拒绝之后它真的没执行。
 */

const approvalIdOf = (text: string): string => {
  const m = /"approvalId":"([^"]+)"/.exec(text);
  if (!m?.[1]) throw new Error(`没找到 approvalId：${text.slice(-500)}`);
  return m[1];
};

/** 造一个"已经存在、删掉就能看出来"的文件 */
function makeVictim(): { workspaceRoot: string; target: string } {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "hibot-resume-"));
  const target = join(workspaceRoot, "待删.txt");
  writeFileSync(target, "这段内容必须活到用户点头为止", "utf8");
  return { workspaceRoot, target };
}

/** 轮询到条件成立；续跑是"决定接口返回之后才跑"，没有 Promise 可等 */
async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待超时：${what}`);
}

/**
 * 手工构造"用户已批准、进程死在执行前"的现场：审批 approved_once，journal 还在。
 * 这是真实崩溃窗口的数据库快照。
 */
function seedApprovedCheckpoint(
  first: ReturnType<typeof makeHost>,
  sessionId: string,
  target: string,
  activeSkill?: { id: string; tools: string[] },
): string {
  const message = first.messages.append({ sessionId, role: "assistant" }).message;
  const part = first.messages.appendPart({
    messageId: message.id,
    kind: "tool_call",
    content: JSON.stringify({ toolName: "delete_path", argsPreview: target, status: "running" }),
  });
  const approval = first.approvals.create({
    sessionId,
    agentId: null,
    toolName: "delete_path",
    description: `delete_path：${target}`,
    reason: "delete_path 会删掉东西，需要你确认",
    argsPreview: target,
    argsRaw: JSON.stringify({ path: target, recursive: false }),
    fingerprint: "fp-crash-after-approve",
    grantScope: null,
    ttlMs: 60 * 60 * 1000,
  });
  if (first.approvals.decide(approval.id, "once")?.status !== "approved_once") {
    throw new Error("审批没有进入 approved_once");
  }
  first.journal.create({
    sessionId,
    agentId: null,
    messageId: message.id,
    toolPartId: part.id,
    approvalId: approval.id,
    toolCallId: "call-crash",
    toolName: "delete_path",
    arguments: JSON.stringify({ path: target, recursive: false }),
    pendingCalls: [],
    chatMessages: [{ role: "user", content: "把这个文件删了" }],
    remainingRounds: 1,
    userText: "把这个文件删了",
    requestedTools: [],
    authorName: "HiBot",
    participants: null,
    ...(activeSkill === undefined ? {} : { activeSkill }),
  });
  return approval.id;
}

function capturingProvider(requests: ChatRequest[]): LlmProvider {
  return {
    id: "resume-capture",
    async *chat(request: ChatRequest): AsyncGenerator<LlmEvent, void, void> {
      requests.push(request);
      yield { type: "text_delta", text: "续跑完成" };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

describe("审批挂起与恢复", () => {
  it("重启后批准：从断点续跑，文件真的被删掉", async () => {
    const { workspaceRoot, target } = makeVictim();
    const provider = scriptedProvider([
      toolCallEvents("call-r1", "delete_path", { path: target }),
      textEvents("删好了"),
    ]);
    const first = makeHost({ provider, workspaceRoot });
    const events: string[] = [];
    first.bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(first.app);
    // 不 await：这个回合会一直停在等审批，和真实进程被杀之前一样
    const hung = Promise.resolve(first.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "把这个文件删了", clientMessageId: "r-1" }),
    }));
    void hung.catch(() => {});

    const asked = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(asked);
    expect(first.journal.getByApproval(approvalId), "断点必须在 await 之前就落库").toBeDefined();
    expect(existsSync(target)).toBe(true);

    // ---- 进程重启 ----
    expect(first.approvals.reclaimPending()).toEqual({ suspended: 1, expired: 0 });
    const second = makeHost({
      db: first.db,
      workspaceRoot,
      provider: scriptedProvider([textEvents("删好了")]),
    });

    const list = await second.app.request("/v1/approvals", { headers: auth });
    const pending = (await list.json()) as { approvals: Array<{ id: string; status: string }> };
    expect(pending.approvals.find((a) => a.id === approvalId)?.status, "挂起也是需要你").toBe("suspended");

    const decided = await second.app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(200);
    expect(((await decided.json()) as { resumed?: boolean }).resumed).toBe(true);

    await until(() => !existsSync(target), "文件被删掉");
    // 只执行一次：续跑复用了断点里那次调用，没有重放
    expect(second.audit.listBySession(sessionId).filter((r) => r.toolName === "delete_path")).toHaveLength(1);

    // 回合收尾了，而不是挂着一条永远"正在输入"的消息
    await until(
      () => second.messages.listBySession(sessionId).some((m) => m.role === "assistant" && m.parts.some((p) => p.kind === "text" && p.content.includes("删好了"))),
      "续跑把回复写完",
    );
    expect(second.journal.getByApproval(approvalId), "断点被这一趟消费掉").toBeUndefined();
    second.db.close();
  });

  it("重启后拒绝：文件原地不动，回合照样收尾（模型收到拒绝）", async () => {
    const { workspaceRoot, target } = makeVictim();
    const provider = scriptedProvider([
      toolCallEvents("call-r2", "delete_path", { path: target }),
      textEvents("那我不动了"),
    ]);
    const first = makeHost({ provider, workspaceRoot });
    const events: string[] = [];
    first.bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(first.app);
    const hung = Promise.resolve(first.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删了这个文件", clientMessageId: "r-2" }),
    }));
    void hung.catch(() => {});
    const approvalId = approvalIdOf(await waitForEvent(events, (s) => s.includes("event: approval.requested")));

    first.approvals.reclaimPending();
    const second = makeHost({
      db: first.db,
      workspaceRoot,
      provider: scriptedProvider([textEvents("那我不动了")]),
    });
    const decided = await second.app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decided.status).toBe(200);

    await until(
      () => second.messages.listBySession(sessionId).some((m) => m.role === "assistant" && m.parts.some((p) => p.kind === "text" && p.content.includes("那我不动了"))),
      "拒绝后回合也要收尾",
    );
    expect(existsSync(target), "拒绝就是真的没执行").toBe(true);
    expect(second.approvals.get(approvalId)?.status).toBe("denied");
    second.db.close();
  });

  it("断点接不上时明确报错，不假装成功", async () => {
    const { workspaceRoot, target } = makeVictim();
    const provider = scriptedProvider([
      toolCallEvents("call-r3", "delete_path", { path: target }),
      textEvents("删好了"),
    ]);
    const first = makeHost({ provider, workspaceRoot });
    const events: string[] = [];
    first.bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(first.app);
    const hung = Promise.resolve(first.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删了这个文件", clientMessageId: "r-3" }),
    }));
    void hung.catch(() => {});
    const approvalId = approvalIdOf(await waitForEvent(events, (s) => s.includes("event: approval.requested")));
    first.approvals.reclaimPending();

    // 重启后的进程没配网关：断点还在，但这一趟根本发不出模型请求
    const second = makeHost({ db: first.db, workspaceRoot, provider: null });
    const decided = await second.app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(409);
    const body = (await decided.json()) as { code: string };
    expect(body.code).toBe("TASK_NOT_RESUMABLE");
    // 没有偷偷执行
    expect(existsSync(target)).toBe(true);
    // 也不能把审批永久写死成 approved：网关补好后用户还得能重新点这次决定
    expect(second.approvals.get(approvalId)?.status).toBe("suspended");
    expect(second.journal.getByApproval(approvalId), "断点还在，接得上之后还能续跑").toBeDefined();
    second.db.close();
  });

  it("批准后执行前崩溃：重启时保留断点并自动续跑，工具真的执行", async () => {
    const { workspaceRoot, target } = makeVictim();
    const first = makeHost({ workspaceRoot });
    const sessionId = await createSession(first.app);

    const approvalId = seedApprovedCheckpoint(first, sessionId, target);
    // 真实的启动流程会先跑 reclaimPending；它不能把这条已批准的断点当垃圾删掉
    expect(first.approvals.reclaimPending()).toEqual({ suspended: 0, expired: 0 });

    // 重启：新进程里没有等待者，只有这条 approved_once + journal
    const second = makeHost({
      db: first.db,
      workspaceRoot,
      provider: scriptedProvider([textEvents("删好了")]),
    });
    await until(() => !existsSync(target), "启动恢复把认可的操作执行掉");
    expect(second.audit.listBySession(sessionId).filter((r) => r.toolName === "delete_path")).toHaveLength(1);
    expect(second.journal.getByApproval(approvalId), "执行完才消费断点").toBeUndefined();
    second.db.close();
  });

  it("重启后续跑保留断点中的技能工具白名单", async () => {
    const { workspaceRoot, target } = makeVictim();
    const first = makeHost({ workspaceRoot });
    const sessionId = await createSession(first.app);
    const approvalId = seedApprovedCheckpoint(first, sessionId, target, {
      id: "weekly-report",
      tools: ["read_file"],
    });
    const requests: ChatRequest[] = [];
    const second = makeHost({ db: first.db, workspaceRoot, provider: capturingProvider(requests) });

    await until(() => !existsSync(target), "续跑执行已批准的文件操作");
    await until(() => requests.length > 0, "续跑后的模型请求");
    const names = requests[0]?.tools?.map((tool) => tool.function.name) ?? [];
    expect(names).toContain("read_file");
    expect(names).not.toContain("write_file");
    expect(second.journal.getByApproval(approvalId)).toBeUndefined();
    second.db.close();
  });

  it("已批准断点跑不起来时，/v1/approvals 带 resumeError 报错并保留断点", async () => {
    const { workspaceRoot, target } = makeVictim();
    const first = makeHost({ workspaceRoot });
    const sessionId = await createSession(first.app);
    const approvalId = seedApprovedCheckpoint(first, sessionId, target);

    // 重启后网关没了：自动恢复跑不起来，但绝不能把这条审批藏起来
    const second = makeHost({ db: first.db, workspaceRoot, provider: null });
    const list = await second.app.request("/v1/approvals", { headers: auth });
    const body = (await list.json()) as {
      approvals: Array<{ id: string; status: string; resumeError?: string | null }>;
    };
    const row = body.approvals.find((a) => a.id === approvalId);
    expect(row?.status).toBe("approved_once");
    expect(row?.resumeError, "必须明确告诉用户操作还没执行、为什么").toBeTruthy();
    // 不能只活在内存里：落库后历史接口也查得到，用户关掉应用回来仍知道这件事没执行
    expect(second.approvals.get(approvalId)?.resumeError).toBeTruthy();
    const hist = await second.app.request("/v1/approvals/history", { headers: auth });
    const histBody = (await hist.json()) as {
      approvals: Array<{ id: string; resumeError?: string | null }>;
    };
    expect(histBody.approvals.find((a) => a.id === approvalId)?.resumeError).toContain("没能执行");
    expect(second.journal.getByApproval(approvalId), "断点保留，补好网关重启还能救").toBeDefined();
    expect(existsSync(target), "没有偷偷执行").toBe(true);
    second.db.close();
  });

  it("会话还在回复另一条消息时，决定挂起的审批返回 409，不覆盖正在跑的回合", async () => {
    const { app, bus, messages, approvals, journal, db } = makeHost({ provider: slowProvider(200) });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写篇长文", clientMessageId: "busy-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: message.part.delta"));

    // 造一条"重启前挂起"的审批：没有内存等待者，只有断点
    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    if (!assistant) throw new Error("这一轮应该已经有助手消息");
    const approval = approvals.create({
      sessionId,
      agentId: "default",
      toolName: "delete_path",
      description: "删掉某个文件",
      reason: "需要确认",
      argsPreview: "keep.txt",
      argsRaw: JSON.stringify({ path: "keep.txt", recursive: false }),
      fingerprint: "fp-busy",
      grantScope: null,
      ttlMs: 60 * 60 * 1000,
    });
    journal.create({
      sessionId,
      agentId: "default",
      messageId: assistant.id,
      toolPartId: "part-busy",
      approvalId: approval.id,
      toolCallId: "call-busy",
      toolName: "delete_path",
      arguments: JSON.stringify({ path: "keep.txt", recursive: false }),
      pendingCalls: [],
      chatMessages: [{ role: "user", content: "删掉 keep.txt" }],
      remainingRounds: 1,
      userText: "删掉 keep.txt",
      requestedTools: [],
      authorName: "HiBot",
      participants: null,
    });

    const decided = await app.request(`/v1/approvals/${approval.id}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(409);
    const problem = (await decided.json()) as { code: string; detail: string };
    expect(problem.code).toBe("CONFLICT");
    expect(problem.detail).toBe("这个会话还在回复另一条消息");
    // 决定没有落地，断点也还在：用户可以等当前回合结束再点
    expect(approvals.get(approval.id)?.status).toBe("pending");
    expect(journal.getByApproval(approval.id)).toBeDefined();

    // 关键：running 没被续跑覆盖——"停止"停掉的仍然是那条慢回合
    const started = Date.now();
    const stopped = await app.request(`/v1/sessions/${sessionId}/interrupt`, { method: "POST", headers: auth });
    expect(await stopped.json()).toEqual({ aborted: true });
    await pending;
    expect(Date.now() - started).toBeLessThan(1500);
    db.close();
  });
});
