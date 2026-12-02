import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeToolCall } from "@hibot/protocol";
import { describe, expect, it } from "vitest";
import type { ChatRequest, LlmEvent, LlmProvider } from "@hibot/llm";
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

const approvalIdOf = (text: string): string => {
  const m = /"approvalId":"([^"]+)"/.exec(text);
  if (!m?.[1]) throw new Error(`没找到 approvalId：${text.slice(-500)}`);
  return m[1];
};

describe("一次完整回合", () => {
  it("发消息 → 收到流式事件 → 消息落库", async () => {
    const { app, bus, messages, db } = makeHost();
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "你好", clientMessageId: "c-1" }),
    });
    expect(sent.status).toBe(200);

    const all = events.join("");
    expect(all).toContain("event: message.created");
    expect(all).toContain("event: message.part.delta");
    expect(all).toContain("event: message.completed");
    expect(all).toContain('"kind":"reasoning"');

    const loaded = messages.listBySession(sessionId);
    expect(loaded).toHaveLength(2);
    expect(loaded[1]?.role).toBe("assistant");
    const assistantText = loaded[1]?.parts.filter((p) => p.kind === "text").map((p) => p.content).join("");
    expect(assistantText).toContain("你好");
    db.close();
  });

  it("达到 45% 后把旧消息折叠成摘要，但原消息仍保留", async () => {
    const requests: ChatRequest[] = [];
    let calls = 0;
    const provider: LlmProvider = {
      id: "compaction-test",
      async *chat(request): AsyncGenerator<LlmEvent, void, void> {
        requests.push(request);
        calls += 1;
        yield { type: "text_delta", text: calls === 1 ? "摘要：第一轮的约束是不能泄露密钥" : "继续处理" };
        yield { type: "usage", inputTokens: 60_000, outputTokens: 5 };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { app, messages, usage, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    for (let index = 0; index < 26; index += 1) {
      const role = index % 2 === 0 ? "user" : "assistant";
      const row = messages.append({ sessionId, role });
      messages.appendPart({ messageId: row.message.id, kind: "text", content: index === 0 ? "第一轮的约束是不能泄露密钥" : `历史消息 ${index}` });
      if (role === "assistant") messages.markCompleted(row.message.id);
    }
    for (let index = 0; index < 3; index += 1) {
      usage.record({ sessionId, agentId: "default", providerId: provider.id, model: "mock-model", promptTokens: 60_000, completionTokens: 5 });
    }
    const before = messages.listBySession(sessionId).length;
    const response = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "继续", clientMessageId: "compaction-1" }),
    });
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages.some((message) => message.content.includes("第一轮的约束是不能泄露密钥"))).toBe(true);
    expect(requests[1]?.messages.some((message) => message.content.includes("摘要：第一轮的约束是不能泄露密钥"))).toBe(true);
    const after = messages.listBySession(sessionId);
    expect(after.length).toBe(before + 2);
    expect(after.flatMap((message) => message.parts).some((part) => part.kind === "compaction")).toBe(true);
    db.close();
  });

  it("关闭上下文压缩后不折叠，并沿用网关上下文超限报错", async () => {
    const provider: LlmProvider = {
      id: "context-limit",
      async *chat(): AsyncGenerator<LlmEvent, void, void> {
        yield { type: "error", code: "400", message: "模型服务返回 400：maximum context length exceeded", retryable: false };
        yield { type: "done", finishReason: "error" };
      },
    };
    const { app, messages, usage, db, dataDir } = makeHost({ provider });
    const sessionId = await createSession(app);
    const disabled = await app.request("/v1/settings/context", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ compactionEnabled: false }),
    });
    expect(disabled.status).toBe(200);
    for (let index = 0; index < 26; index += 1) {
      const role = index % 2 === 0 ? "user" : "assistant";
      const row = messages.append({ sessionId, role });
      messages.appendPart({ messageId: row.message.id, kind: "text", content: `历史消息 ${index}` });
      if (role === "assistant") messages.markCompleted(row.message.id);
    }
    for (let index = 0; index < 3; index += 1) {
      usage.record({ sessionId, agentId: "default", providerId: provider.id, model: "mock-model", promptTokens: 60_000, completionTokens: 5 });
    }
    const before = messages.listBySession(sessionId).length;
    const response = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "继续", clientMessageId: "compaction-disabled" }),
    });
    expect(response.status).toBe(500);
    const problem = (await response.json()) as { detail: string };
    expect(problem.detail).toContain("网关报错");
    const after = messages.listBySession(sessionId);
    expect(after.length).toBe(before + 2);
    expect(after.flatMap((message) => message.parts).some((part) => part.kind === "compaction")).toBe(false);
    void dataDir;
    db.close();
  });

  it("同一 clientMessageId 重发返回 409，不会悄悄再跑一轮", async () => {
    const { app, messages, db } = makeHost();
    const sessionId = await createSession(app);
    const body = JSON.stringify({ text: "hi", clientMessageId: "same" });

    const first = await app.request(`/v1/sessions/${sessionId}/messages`, { method: "POST", headers: auth, body });
    expect(first.status).toBe(200);
    const again = await app.request(`/v1/sessions/${sessionId}/messages`, { method: "POST", headers: auth, body });
    expect(again.status).toBe(409);

    const loaded = messages.listBySession(sessionId);
    expect(loaded.filter((m) => m.role === "user")).toHaveLength(1);
    // 助手消息也只有一条：多一条就等于又调了一次模型、又可能执行一次工具
    expect(loaded.filter((m) => m.role === "assistant")).toHaveLength(1);
    db.close();
  });

  it("空消息被拒（400 + 可读中文）", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "", clientMessageId: "x" }),
    });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { code: string; title: string };
    expect(problem.code).toBe("VALIDATION_FAILED");
    expect(problem.title).not.toBe("");
    db.close();
  });

  it("向不存在的会话发消息返回 404", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/sessions/nope/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "x", clientMessageId: "c" }),
    });
    expect(res.status).toBe(404);
    db.close();
  });
});

describe("工具调用", () => {
  it("安全命令直接执行，结果回灌给模型", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-1", "run_command", { command: "echo hibot-tool-ok" }),
      textEvents("命令跑完了"),
    ]);
    const { app, bus, messages, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const sent = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "跑个命令", clientMessageId: "t-1" }),
    });
    expect(sent.status).toBe(200);

    const all = events.join("");
    expect(all).toContain("event: tool.call.started");
    expect(all).toContain("event: tool.call.finished");
    // 安全命令不该弹审批
    expect(all).not.toContain("event: approval.requested");

    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    const toolPart = assistant?.parts.find((p) => p.kind === "tool_call");
    expect(toolPart).toBeDefined();
    const payload = JSON.parse(toolPart?.content ?? "{}") as { toolName: string; status: string };
    expect(payload.toolName).toBe("run_command");
    expect(payload.status).toBe("ok");
    db.close();
  });

  it("危险命令触发审批；用户拒绝后模型收到拒绝并换方法", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-2", "run_command", { command: "rm -rf build" }),
      textEvents("好的，我不删了"),
    ]);
    const { app, bus, messages, db, approvals } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "清理一下构建产物", clientMessageId: "t-2" }),
    });

    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    expect(all).toContain("递归删除");
    const approvalId = approvalIdOf(all);

    const decided = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decided.status).toBe(200);

    await pending;

    const after = events.join("");
    expect(after).toContain("event: approval.resolved");
    expect(approvals.get(approvalId)?.status).toBe("denied");

    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    const toolPart = assistant?.parts.find((p) => p.kind === "tool_call");
    expect(JSON.parse(toolPart?.content ?? "{}").status).toBe("denied");
    db.close();
  });

  it("批准后工具真的执行了（真的删掉 build 目录，而不是只看路径长度）", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-3", "delete_path", { path: "build", recursive: true }),
      textEvents("删完了"),
    ]);
    const { app, bus, workspaceRoot, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    // 先造一个真实存在的 build 目录与文件：断言"目录没了"才有意义
    const buildDir = join(workspaceRoot, "build");
    mkdirSync(buildDir, { recursive: true });
    writeFileSync(join(buildDir, "artifact.txt"), "构建产物", "utf8");
    expect(existsSync(buildDir)).toBe(true);

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 build 目录", clientMessageId: "t-3" }),
    });

    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(all);

    const decided = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(200);

    await pending;
    expect(existsSync(buildDir), "批准之后 build 目录必须真的被删掉").toBe(false);
    db.close();
  });

  it("完全档下工作区外命令要审批，批准后真的执行", async () => {
    const outside = mkdtempSync(join(tmpdir(), "hibot-full-tier-"));
    const marker = join(outside, "result.txt");
    try {
      const provider = scriptedProvider([
        toolCallEvents("call-full", "run_command", {
          command: "echo full-tier > result.txt",
          cwd: outside,
        }),
        textEvents("跑完了"),
      ]);
      const { app, bus, db } = makeHost({ provider, tier: "full" });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });

      // 默认 Bot 的档位是 workspace，会把全局 full 收紧；要测完全档必须显式建一只 full Bot
      const created = await app.request("/v1/agents", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "完全档助手", tier: "full" }),
      });
      const agentId = ((await created.json()) as { agent: { id: string } }).agent.id;
      const sessionId = await createSession(app, agentId);
      const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "在工作区外跑个命令", clientMessageId: "t-full" }),
      });

      const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
      expect(all).toContain("工作区外的路径");
      const approvalId = approvalIdOf(all);

      const decided = await app.request(`/v1/approvals/${approvalId}/decide`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ decision: "once" }),
      });
      expect(decided.status).toBe(200);
      await pending;

      // 只断言"发过 approval"是假绿：要在工作区外看到命令真的执行了
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toContain("full-tier");
      db.close();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("完全档：批准后真的写到工作区外", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "hibot-host-outside-"));
    const target = join(outsideDir, "approved.txt");
    try {
      const provider = scriptedProvider([
        toolCallEvents("call-out", "write_file", { path: target, content: "批准后写入" }),
        textEvents("写完了"),
      ]);
      const { app, bus, agents, db } = makeHost({ provider, tier: "full" });
      // 全局档位是上限，Bot 自己是 workspace 时有效档位会被收紧；这个用例要测满档
      agents.update("default", { tier: "full" });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });

      const sessionId = await createSession(app);
      const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "写到工作区外", clientMessageId: "t-out" }),
      });

      const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
      const approvalId = approvalIdOf(all);
      await app.request(`/v1/approvals/${approvalId}/decide`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ decision: "once" }),
      });
      await pending;

      expect(readFileSync(target, "utf8")).toBe("批准后写入");
      db.close();
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("工作区档：工作区外写入直接拒绝，不弹审批", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "hibot-host-outside-"));
    const target = join(outsideDir, "denied.txt");
    try {
      const provider = scriptedProvider([
        toolCallEvents("call-denied", "write_file", { path: target, content: "不该写入" }),
        textEvents("没写"),
      ]);
      const { app, bus, messages, db } = makeHost({ provider, tier: "workspace" });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });

      const sessionId = await createSession(app);
      await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "写到工作区外", clientMessageId: "t-denied" }),
      });

      expect(events.join("")).not.toContain("event: approval.requested");
      const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
      const toolPart = assistant?.parts.find((p) => p.kind === "tool_call");
      expect(JSON.parse(toolPart?.content ?? "{}").status).toBe("denied");
      expect(existsSync(target)).toBe(false);
      db.close();
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("delete_path 递归删除的审批描述写明动作与目标", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-del", "delete_path", { path: "build", recursive: true }),
      textEvents("不删了"),
    ]);
    const { app, bus, approvals, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 build 目录", clientMessageId: "t-del-desc" }),
    });
    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    // 「动作 · 目标」：和聊天里工具卡的标题是同一句话（词表在 @hibot/protocol）
    expect(all).toContain('"description":"递归删除 · build"');

    const approvalId = approvalIdOf(all);
    await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    await pending;
    expect(approvals.get(approvalId)?.status).toBe("denied");
    db.close();
  });

  /**
   * 普通命令的审批卡不该带红标。
   *
   * 注意这个用例为什么要在完全档下造：默认（工作区）档里 `echo hi` 根本不会弹审批
   * ——decide() 只在路径越界（且完全档）、递归删除、破坏性命令、密钥/系统目录时才 ask。
   * 所以"普通命令的审批卡长什么样"这件事，只有完全档访问工作区外路径时才看得见；
   * 默认档下所有能弹出来的审批都确实该标红。
   */
  it("普通命令的审批卡：描述是「动作 · 目标」，且不标高风险", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "hibot-host-outside-"));
    try {
      const provider = scriptedProvider([
        toolCallEvents("call-echo", "run_command", { command: "echo hi", cwd: outsideDir }),
        textEvents("没跑"),
      ]);
      const { app, bus, agents, approvals, db } = makeHost({ provider, tier: "full" });
      // 全局档位是上限，Bot 自己是 workspace 时有效档位会被收紧
      agents.update("default", { tier: "full" });
      const events: string[] = [];
      bus.subscribe({ write: (c) => events.push(c), close: () => {} });

      const sessionId = await createSession(app);
      const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "在工作区外跑个 echo", clientMessageId: "t-echo" }),
      });
      const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));

      expect(all).toContain('"description":"运行命令 · echo hi"');
      // 红标只在真该看一眼时出现：echo hi 不该出现
      expect(all).toContain('"highRisk":false');

      const approvalId = approvalIdOf(all);
      await app.request(`/v1/approvals/${approvalId}/decide`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ decision: "deny" }),
      });
      await pending;
      expect(approvals.get(approvalId)?.status).toBe("denied");
      db.close();
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("未知工具返回可用工具清单，而不是崩掉", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-4", "delete_everything", {}),
      textEvents("换个工具"),
    ]);
    const { app, messages, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删库", clientMessageId: "t-4" }),
    });

    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    const toolPart = assistant?.parts.find((p) => p.kind === "tool_call");
    expect(toolPart?.content).toContain("未知工具");
    db.close();
  });

  it("参数不合法时不执行，把问题告诉模型", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-5", "read_file", {}),
      textEvents("我需要更具体的路径"),
    ]);
    const { app, messages, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "读个文件", clientMessageId: "t-5" }),
    });

    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    const toolPart = assistant?.parts.find((p) => p.kind === "tool_call");
    expect(JSON.parse(toolPart?.content ?? "{}").status).toBe("error");
    db.close();
  });

  it("只读档下 run_command 直接拒，不弹审批", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-6", "run_command", { command: "echo hi" }),
      textEvents("没权限"),
    ]);
    const { app, bus, messages, db } = makeHost({ provider, tier: "readonly" });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "跑命令", clientMessageId: "t-6" }),
    });

    expect(events.join("")).not.toContain("event: approval.requested");
    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    const toolPart = assistant?.parts.find((p) => p.kind === "tool_call");
    expect(JSON.parse(toolPart?.content ?? "{}").status).toBe("denied");
    db.close();
  });
});

describe("工具审计", () => {
  it("被拒的调用也要留痕（红线 3：每条调用都必须能回答谁让 AI 做了什么）", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-a1", "run_command", { command: "echo hi" }),
      textEvents("没权限"),
    ]);
    const { app, audit, db } = makeHost({ provider, tier: "readonly" });
    const sessionId = await createSession(app);
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "跑个命令", clientMessageId: "a-1" }),
    });

    const rows = audit.listBySession(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      toolName: "run_command",
      verdict: "deny",
      outcome: "denied",
      ruleId: "tier.too_low",
    });
    db.close();
  });

  it("通过审批后执行的调用留下 ask + 指纹", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-a2", "run_command", { command: "rm -rf build" }),
      textEvents("好"),
    ]);
    const { app, bus, audit, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "清理", clientMessageId: "a-2" }),
    });
    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    await app.request(`/v1/approvals/${approvalIdOf(all)}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    await pending;

    const row = audit.listBySession(sessionId)[0];
    expect(row?.verdict).toBe("ask");
    expect(row?.ruleId).toBe("cmd.recursive_delete");
    expect(row?.outcome).not.toBe("denied");
    expect(row?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    db.close();
  });
});

describe("记住的授权", () => {
  it("批准并记住后同一命令不再问；换了参数必须重新问", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-g1", "run_command", { command: "git push --force origin main" }),
      textEvents("第一次批了"),
      toolCallEvents("call-g2", "run_command", { command: "git push --force origin main" }),
      textEvents("第二次不该问"),
      toolCallEvents("call-g3", "run_command", { command: "git push --force origin dev" }),
      textEvents("换了分支所以又问"),
    ]);
    const { app, bus, messages, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const send = async (id: string): Promise<Response> =>
      await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "推一下", clientMessageId: id }),
      });

    // 第一次：弹审批，选"批准并记住"
    const first = send("g-1");
    await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const firstId = approvalIdOf(events.join(""));
    await app.request(`/v1/approvals/${firstId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "always" }),
    });
    await first;

    const askedOnce = (events.join("").match(/event: approval\.requested/g) ?? []).length;
    expect(askedOnce).toBe(1);

    // 刚写入的授权不能反过来取消这次调用：复核要排在写授权之前。
    // 以前这里会被判"复核未通过"，用户点了"总是允许"却什么都没发生。
    expect(events.join("")).not.toContain("复核未通过");
    const toolCards = messages
      .listBySession(sessionId)
      .flatMap((m) => m.parts)
      .filter((p) => p.kind === "tool_call")
      .map((p) => JSON.parse(p.content) as { status?: string });
    // 命令本身可能失败（测试环境里没有远端仓库），但绝不能是 denied：
    // denied 意味着这次调用被审批流程取消掉，用户点了"总是允许"却什么都没发生
    expect(toolCards[0]?.status, "批准并记住之后，这一次必须真的进入执行").not.toBe("denied");

    // 第二次：同一条命令，指纹命中，不再弹卡
    await send("g-2");
    const askedTwice = (events.join("").match(/event: approval\.requested/g) ?? []).length;
    expect(askedTwice, "同一指纹不该再次弹卡").toBe(1);

    // 第三次：参数变了（分支不同），必须重新问——这是指纹授权的全部意义
    const third = send("g-3");
    await waitForEvent(events, (s) => (s.match(/event: approval\.requested/g) ?? []).length === 2);
    const thirdId = [...events.join("").matchAll(/"approvalId":"([^"]+)"/g)].at(-1)?.[1];
    expect(thirdId).toBeTruthy();
    await app.request(`/v1/approvals/${thirdId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    await third;
    db.close();
  });
});

describe("复核未通过（批次 A2）", () => {
  it("批准后文件被换掉：审批改判成 revoked，历史不再写「已批准」", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-recheck", "delete_path", { path: "keep.txt", recursive: true }),
      textEvents("好，我不删了"),
    ]);
    const { app, bus, approvals, audit, db, workspaceRoot } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    // 工作区里先放一个普通目录：删它只弹审批（递归删除永远要问）
    const target = join(workspaceRoot, "keep.txt");
    mkdirSync(target, { recursive: true });
    mkdirSync(join(workspaceRoot, ".git"), { recursive: true });

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 keep.txt", clientMessageId: "recheck-1" }),
    });
    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(all);

    /*
     * 用户看着卡片的这段时间里，目标被换成了指向 .git 的联接——
     * 这正是红线 8 要防的那件事（批准的是几分钟前的世界）。
     */
    rmSync(target, { recursive: true, force: true });
    symlinkSync(join(workspaceRoot, ".git"), target, "junction");

    const decided = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(200);
    await pending;

    // 库里必须改判：批准过但一次都没执行，不能停在 approved
    const row = approvals.get(approvalId);
    expect(row?.status, "复核没过就是 revoked，不是 approved").toBe("revoked");
    // 原因用的是用户看见的那个路径（keep.txt），判定命中的是它解析后的 .git——两件事都要对得上
    expect(row?.revokedReason, "改判的原因要落库，历史里才显示得出为什么").toContain("不允许访问");
    expect(row?.decidedAt, "用户点批准的时间要留着").not.toBeNull();

    // 审计写的是复核失败，不是"系统放行"
    const auditRow = audit.listBySession(sessionId)[0];
    expect(auditRow?.ruleId).toBe("recheck.failed");
    expect(auditRow?.outcome).toBe("denied");

    // 事件也如实说：decision 是 revoked，并带上原因
    expect(events.join("")).toContain('"decision":"revoked"');
    expect(events.join("")).toContain('"reason":"这个目录不允许访问');

    // 历史接口里那条的结论就是 revoked（界面据此写「已批准 · 复核未通过」）
    const history = (await (await app.request("/v1/approvals/history", { headers: auth })).json()) as {
      approvals: Array<{ id: string; status: string; revokedReason?: string | null }>;
    };
    const stored = history.approvals.find((item) => item.id === approvalId);
    expect(stored?.status).toBe("revoked");
    expect(stored?.revokedReason).toContain("不允许访问");

    // 终态不许再改：approval 已批准但没执行，再点批准只能是 409
    const again = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(again.status, "revoked 是终态，再决定必须被拒").toBe(409);
    expect(approvals.get(approvalId)?.status).toBe("revoked");
    db.close();
  });

  it("交互回合的审批等 1 小时（批次 A4）", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-ttl", "delete_path", { path: "keep.txt", recursive: true }),
      textEvents("好"),
    ]);
    const { app, bus, approvals, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 keep.txt", clientMessageId: "ttl-1" }),
    });
    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(all);

    const row = approvals.get(approvalId);
    expect(row?.background, "用户在电脑前发的消息：不是后台回合").toBe(false);
    expect((row?.expiresAt ?? 0) - (row?.createdAt ?? 0)).toBe(60 * 60 * 1000);

    await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    await pending;
    db.close();
  });
});

describe("中断回合", () => {
  it("点了停止就真的停：立刻收尾，不报错", async () => {
    const { app, bus, db } = makeHost({ provider: slowProvider(200) });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const started = Date.now();
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写篇长文", clientMessageId: "i-1" }),
    });

    await waitForEvent(events, (s) => s.includes("event: message.part.delta"));
    const res = await app.request(`/v1/sessions/${sessionId}/interrupt`, { method: "POST", headers: auth });
    expect(await res.json()).toEqual({ aborted: true });

    await pending;
    const elapsed = Date.now() - started;
    // 200 × 20ms ≈ 4s；中断生效的话应该远小于此
    expect(elapsed).toBeLessThan(1500);

    const all = events.join("");
    expect(all).toContain("event: message.completed");
    expect(all).not.toContain('"type":"error"');
    db.close();
  });

  it("同一会话并发第二条消息返回 409，且第一条仍能被停止", async () => {
    const { app, bus, db } = makeHost({ provider: slowProvider(200) });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const first = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写篇长文", clientMessageId: "c-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: message.part.delta"));

    // 两条并行回合会交错写同一份消息流，后一条的 finally 还会删掉前一条的取消器
    const second = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "再来一篇", clientMessageId: "c-2" }),
    });
    expect(second.status).toBe(409);

    const stopped = await app.request(`/v1/sessions/${sessionId}/interrupt`, {
      method: "POST",
      headers: auth,
    });
    expect(await stopped.json()).toEqual({ aborted: true });
    await first;
    db.close();
  });

  it("等审批时点停止：审批记成超时，不伪造一次拒绝", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-abort", "delete_path", { path: "keep.txt" }),
      textEvents("不该走到这里"),
    ]);
    const { app, bus, approvals, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 keep.txt", clientMessageId: "ab-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(events.join(""));

    const stopped = await app.request(`/v1/sessions/${sessionId}/interrupt`, {
      method: "POST",
      headers: auth,
    });
    expect(await stopped.json()).toEqual({ aborted: true });
    await pending;

    // 用户点的是"停止"：历史里是超时，不是"我拒绝过"
    expect(approvals.get(approvalId)?.status).toBe("expired");
    db.close();
  });

  it("没有回合在跑时中断是幂等的，不报错", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    const res = await app.request(`/v1/sessions/${sessionId}/interrupt`, { method: "POST", headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ aborted: false });
    db.close();
  });
});

describe("审批接口", () => {
  it("处理过的审批再决定返回 409，不会重复放行", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-7", "run_command", { command: "rm -rf build" }),
      textEvents("好"),
    ]);
    const { app, bus, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删 build", clientMessageId: "t-7" }),
    });

    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(all);

    const first = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(first.status).toBe(200);
    await pending;

    const second = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code: string }).code).toBe("APPROVAL_ALREADY_DECIDED");
    db.close();
  });

  it("决定值不合法返回 400", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/approvals/whatever/decide", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "maybe" }),
    });
    expect(res.status).toBe(400);
    db.close();
  });

  it("不存在的审批返回 404", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/approvals/nope/decide", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(res.status).toBe(404);
    db.close();
  });
});

/**
 * 宿主侧只说"上一次的档位"，界面得知道"上限在哪"。
 *
 * 这里守的是不再撒谎的那句话：Bot 选了「完全」，但宿主全局是「工作区」时它不会生效，
 * 界面必须能从接口里读到这个上限（GET /v1/agents 故意不动：那是 Bot 自己的字段）。
 */
describe("权限档位现状", () => {
  it("默认工作区档：全局与上限都是工作区", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/settings/permission", { headers: auth });
    expect(res.status).toBe(200);
    // source=default：这一档不是用户设的，是兜底默认值（设置里能改全局档位之后新增的字段）
    expect(await res.json()).toEqual({ global: "workspace", ceiling: "workspace", source: "default" });
    db.close();
  });

  it("宿主以完全档启动时，上限跟着变", async () => {
    const { app, db } = makeHost({ tier: "full" });
    const body = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as {
      global: string;
      ceiling: string;
    };
    expect(body).toEqual({ global: "full", ceiling: "full", source: "default" });
    db.close();
  });
});

/**
 * 工具标题词表住在 @hibot/protocol（宿主与渲染器共用）。
 *
 * protocol 包自己没有测试目录可以动，而这份词表的使用方正是宿主（审批卡标题），
 * 所以验证放在这里：它一旦漂回「delete_path：keep.txt」，这条用例先红。
 */
describe("工具标题词表", () => {
  it("「动作 · 目标」，删除按是否递归分开说", () => {
    expect(describeToolCall("delete_path", { path: "keep.txt" })).toBe("删除 · keep.txt");
    // 递归与单文件删除的后果差一个数量级，标题里必须看得出来
    expect(describeToolCall("delete_path", { path: "build", recursive: true })).toBe("递归删除 · build");
    expect(describeToolCall("run_command", { command: "npm test" })).toBe("运行命令 · npm test");
    expect(describeToolCall("write_file", { path: "notes.md" })).toBe("写文件 · notes.md");
    expect(describeToolCall("edit_file", { path: "notes.md" })).toBe("改文件 · notes.md");
  });

  it("没有目标时只给动作；陌生工具不猜它在干什么", () => {
    expect(describeToolCall("list_dir", {})).toBe("看目录");
    expect(describeToolCall("mystery_tool", { path: "a.txt" })).toBe("调用工具 · a.txt");
    expect(describeToolCall("mystery_tool", null)).toBe("调用工具");
    expect(describeToolCall("run_command", "[不是对象]")).toBe("运行命令");
  });

  it("超长命令截断，不把按钮顶出屏幕", () => {
    const long = "x".repeat(600);
    const text = describeToolCall("run_command", { command: long });
    expect(text.length).toBe(400);
    expect(text.startsWith("运行命令 · ")).toBe(true);
  });
});
