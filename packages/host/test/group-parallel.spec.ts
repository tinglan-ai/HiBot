import { describe, expect, it } from "vitest";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import { auth, makeHost, slowProvider, toolCallEvents } from "./helpers.js";

/**
 * 群聊并行回复 + 重启后续跑剩余参与者。
 *
 * 旧实现是 for (const plan of plans) await runAssistantTurn(...)：N 个参与者
 * 串行排队，最后一个用户消息唤醒的其实是"排在前面的那只答完才轮到"的队列。
 * 这里盯四件事：真的并行、上下文互相隔离、停止能停住全部、重启只补没跑完的人。
 */

interface ParsedEvent {
  type: string;
  seq: number;
  sessionId?: string;
  agentId?: string;
  active?: boolean;
  messageId?: string;
  delta?: string;
  message?: {
    id: string;
    role: string;
    authorAgentId: string | null;
    parts: Array<{ kind: string; content: string }>;
  };
}

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  authorAgentId: string | null;
  parts: Array<{ kind: string; content: string }>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const noop = (): void => {};

/** 一个可以从外面放行的 Promise：测试用它卡住某只 Bot 的请求，制造并行窗口。 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = noop;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function capture(bus: ReturnType<typeof makeHost>["bus"]): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  bus.subscribe({
    write: (chunk) => {
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        events.push(JSON.parse(line.slice("data: ".length)) as ParsedEvent);
      }
    },
    close: () => {},
  });
  return events;
}

/** 建一个带人格的 Bot：系统提示里才有「你叫「名字」」，测试靠它区分是哪个参与者在请求。 */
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
    body: JSON.stringify({ agentId, participantIds, title: "并行群" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { session: { id: string } }).session.id;
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

/** 轮询到条件成立；并行/恢复都是"接口之外异步发生"的事，没有 Promise 可 await。 */
async function until(check: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${what}`);
}

/** 按系统提示里的身份判断是哪只 Bot 在请求（群聊的参与者名单会把别人名字也带进去）。 */
function systemOf(request: { messages: Array<{ role: string; content: string }> }): string {
  return request.messages.find((m) => m.role === "system")?.content ?? "";
}

const isAgent = (system: string, name: string): boolean => system.includes(`你叫「${name}」`);

describe("群聊并行", () => {
  it("两只 Bot 的 typing true 都先于任一条回复出现；回复作者正确，API 返回最后完成的消息", async () => {
    // 小周快、小蓝慢：证明返回的是"最后完成"而不是"最后创建"的消息
    const provider: LlmProvider = {
      id: "staggered",
      async *chat(request) {
        const slow = !isAgent(systemOf(request), "小周");
        await sleep(slow ? 80 : 10);
        yield { type: "text_delta", text: slow ? "我是小蓝" : "我是小周" };
        yield { type: "usage", inputTokens: 10, outputTokens: 5 };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { app, bus, db } = makeHost({ provider });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    const events = capture(bus);

    const res = await app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "大家看下这个方案", clientMessageId: "p-1" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messageId: string };

    const messages = await listMessages(app, group);
    // 用户消息只落一次；两条回复各自署名，顺序按消息创建顺序（主 Bot 先）
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(messages[1]?.authorAgentId).toBe(primary);
    expect(messages[2]?.authorAgentId).toBe(zhou);
    expect(messages[1]?.parts.some((p) => p.content.includes("我是小蓝"))).toBe(true);
    expect(messages[2]?.parts.some((p) => p.content.includes("我是小周"))).toBe(true);
    // 小周先完成、小蓝后完成：返回的是小蓝的消息
    expect(body.messageId).toBe(messages[1]?.id);

    // 并行证据：串行时第二只的 typing true 必然在第一条回复之后
    const firstDeltaAt = events.findIndex((e) => e.type === "message.part.delta");
    expect(firstDeltaAt).toBeGreaterThan(-1);
    for (const agentId of [primary, zhou]) {
      const trueAt = events.findIndex(
        (e) => e.type === "agent.typing" && e.agentId === agentId && e.active === true,
      );
      expect(trueAt, `${agentId} 的 typing true 没出现`).toBeGreaterThanOrEqual(0);
      expect(trueAt, `${agentId} 的 typing true 必须早于第一条回复正文`).toBeLessThan(firstDeltaAt);
    }
    db.close();
  });

  it("并行时 B 的请求上下文不含 A 正在写的半截回复", async () => {
    /** A 先写半句就停住；B 在这个窗口里发请求。 */
    const bRequested = deferred();
    const aHalfWritten = deferred();
    const captured: { agent: string; text: string }[] = [];
    const provider: LlmProvider = {
      id: "capture",
      async *chat(request) {
        const system = systemOf(request);
        if (isAgent(system, "小蓝")) {
          // 先吐半句并落库，然后等 B 的请求已经发生再继续
          yield { type: "text_delta", text: "A-HALF" };
          await bRequested.promise;
          yield { type: "text_delta", text: "-TAIL" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        // B：等测试确认 A 的半截已经写进库再发请求
        await aHalfWritten.promise;
        captured.push({
          agent: "B",
          text: request.messages.map((m) => `${m.role}:${m.content}`).join("\n"),
        });
        bRequested.resolve();
        yield { type: "text_delta", text: "B-REPLY" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { app, bus, db } = makeHost({ provider });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    bus.subscribe({
      write: (chunk) => {
        if (chunk.includes("A-HALF")) aHalfWritten.resolve();
      },
      close: () => {},
    });

    const res = await app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "大家看下这个方案", clientMessageId: "p-2" }),
    });
    expect(res.status).toBe(200);

    expect(captured).toHaveLength(1);
    const bContext = captured[0]?.text ?? "";
    // 关键断言：B 只看到本轮用户消息之前的历史，没看到 A 写了一半的 "A-HALF"
    expect(bContext).not.toContain("A-HALF");
    expect(bContext).not.toContain("-TAIL");
    // 但用户这句话必须在，否则上下文被切过头了
    expect(bContext).toContain("大家看下这个方案");
    db.close();
  });

  it("停止能中断全部，不留下常驻 typing", async () => {
    const { app, bus, turnPlans, db } = makeHost({ provider: slowProvider(200) });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    const events = capture(bus);

    const sending = app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写篇长文", clientMessageId: "p-stop" }),
    });
    await until(
      () => events.filter((e) => e.type === "agent.typing" && e.active === true).length === 2,
      "两只 Bot 都开始输入",
    );
    const interrupted = await app.request(`/v1/sessions/${group}/interrupt`, {
      method: "POST",
      headers: auth,
    });
    expect(await interrupted.json()).toEqual({ aborted: true });
    await sending;

    for (const agentId of [primary, zhou]) {
      const mine = events.filter((e) => e.type === "agent.typing" && e.agentId === agentId);
      // 一亮一灭，且最后必须是灭：否则界面上会永远显示"正在输入"
      expect(mine.map((e) => e.active), agentId).toEqual([true, false]);
    }
    // 用户主动停止后，这轮计划不能留在 running 里等下次重启偷偷补跑
    expect(turnPlans.listRunning()).toHaveLength(0);
    db.close();
  });

  it("同一会话并发入口仍然 409", async () => {
    const { app, bus, db } = makeHost({ provider: slowProvider(100) });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    const events = capture(bus);

    const sending = app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "第一句", clientMessageId: "p-busy-1" }),
    });
    await until(
      () => events.some((e) => e.type === "agent.typing" && e.active === true),
      "第一轮开始",
    );
    const second = await app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "第二句", clientMessageId: "p-busy-2" }),
    });
    expect(second.status).toBe(409);
    await app.request(`/v1/sessions/${group}/interrupt`, { method: "POST", headers: auth });
    await sending;
    db.close();
  });

  it("多个 Bot 同时请求审批：各自独立，journal 多条并存不互相覆盖", async () => {
    const rounds: Record<string, number> = {};
    const provider: LlmProvider = {
      id: "approvals",
      async *chat(request) {
        const system = systemOf(request);
        const name = isAgent(system, "小周") ? "小周" : "小蓝";
        const round = (rounds[name] = (rounds[name] ?? 0) + 1);
        if (round === 1) {
          const events: LlmEvent[] = toolCallEvents(
            `call-${name}`,
            "delete_path",
            { path: name === "小周" ? "zhou.txt" : "lan.txt" },
          );
          for (const event of events) yield event;
          return;
        }
        yield { type: "text_delta", text: `${name} 不删了` };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const { app, approvals, journal, db } = makeHost({ provider });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);

    const sending = app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "把两个文件都删了", clientMessageId: "p-approve" }),
    });
    await until(() => approvals.listPendingAll().length === 2, "两条审批都出现");

    const pending = approvals.listPendingAll();
    expect(new Set(pending.map((a) => a.agentId))).toEqual(new Set([primary, zhou]));
    // 两条断点各自独立：不同的审批、不同的消息、不同的 Bot，谁也没覆盖谁
    const checkpoints = journal.listAll();
    expect(checkpoints).toHaveLength(2);
    expect(new Set(checkpoints.map((c) => c.approvalId))).toEqual(new Set(pending.map((a) => a.id)));
    expect(new Set(checkpoints.map((c) => c.messageId)).size).toBe(2);
    expect(new Set(checkpoints.map((c) => c.agentId))).toEqual(new Set([primary, zhou]));

    const primaryApproval = pending.find((a) => a.agentId === primary);
    const zhouApproval = pending.find((a) => a.agentId === zhou);
    expect(primaryApproval).toBeDefined();
    expect(zhouApproval).toBeDefined();

    // 先拒主 Bot：只消费它自己的断点，小周那条必须原样还在
    const denyA = await app.request(`/v1/approvals/${primaryApproval?.id ?? ""}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(denyA.status).toBe(200);
    await until(() => journal.listAll().length === 1, "主 Bot 的断点被消费、小周的断点还在");
    expect(journal.getByApproval(zhouApproval?.id ?? "")).toBeDefined();
    expect(approvals.get(zhouApproval?.id ?? "")?.status).toBe("pending");

    // 再拒小周：两只都收尾，各写各的回复
    const denyB = await app.request(`/v1/approvals/${zhouApproval?.id ?? ""}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(denyB.status).toBe(200);
    const res = await sending;
    expect(res.status).toBe(200);

    const messages = await listMessages(app, group);
    expect(messages.map((m) => m.authorAgentId)).toEqual([null, primary, zhou]);
    expect(messages[1]?.parts.some((p) => p.content.includes("小蓝 不删了"))).toBe(true);
    expect(messages[2]?.parts.some((p) => p.content.includes("小周 不删了"))).toBe(true);
    expect(journal.listAll()).toHaveLength(0);
    db.close();
  });
});

describe("重启后续跑剩余参与者", () => {
  it("第一只完成后进程死掉：重启只补跑第二只，第一只模型请求不增加", async () => {
    let aCalls = 0;
    const bHangs = new Promise<void>(() => {});
    const firstProvider: LlmProvider = {
      id: "first",
      async *chat(request) {
        const system = systemOf(request);
        if (isAgent(system, "小蓝")) {
          aCalls += 1;
          yield { type: "text_delta", text: "A-OK" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        // 小周这一轮还没开始回，进程就"死了"：Promise 永远不 resolve
        await bHangs;
        yield { type: "text_delta", text: "不应出现" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const first = makeHost({ provider: firstProvider });
    const primary = await createAgent(first.app, "小蓝");
    const zhou = await createAgent(first.app, "小周");
    const group = await createGroup(first.app, primary, [zhou]);

    void Promise.resolve(
      first.app.request(`/v1/sessions/${group}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "大家各自报一下", clientMessageId: "p-restart" }),
      }),
    ).catch(() => {});
    await until(() => {
      const plan = first.turnPlans.listRunning()[0];
      return plan !== undefined && plan.completedIds.includes(primary);
    }, "第一只完成、第二只还挂着");
    const plan = first.turnPlans.listRunning()[0];
    expect(plan).toBeDefined();
    expect(plan?.completedIds).toEqual([primary]);
    expect(aCalls).toBe(1);

    // ---- 进程重启：新 app 读同一个库，内存里的挂起任务全部消失 ----
    const secondCalls: string[] = [];
    let maxRecoveryConcurrency = 0;
    let recoveryInFlight = 0;
    const secondProvider: LlmProvider = {
      id: "second",
      async *chat(request) {
        recoveryInFlight += 1;
        maxRecoveryConcurrency = Math.max(maxRecoveryConcurrency, recoveryInFlight);
        secondCalls.push(isAgent(systemOf(request), "小周") ? "小周" : "小蓝");
        await sleep(30);
        yield { type: "text_delta", text: "B-RECOVERED" };
        yield { type: "done", finishReason: "stop" };
        recoveryInFlight -= 1;
      },
    };
    const second = makeHost({ db: first.db, provider: secondProvider });
    await until(
      () =>
        second.messages
          .listBySession(group)
          .some(
            (m) =>
              m.role === "assistant" &&
              m.authorAgentId === zhou &&
              m.parts.some((p) => p.content.includes("B-RECOVERED")),
          ),
      "第二只被补跑",
    );

    // 只补了小周：小蓝一次模型请求都没再发（重启不重答已经回完的人）
    expect(secondCalls).toEqual(["小周"]);
    expect(aCalls).toBe(1);
    expect(maxRecoveryConcurrency).toBeLessThanOrEqual(3);
    const after = second.turnPlans.get(plan?.id ?? "");
    expect(after?.status).toBe("done");
    expect((after?.completedIds ?? []).toSorted()).toEqual([primary, zhou].toSorted());
    // 用户消息没有被恢复流程再落一遍
    expect(second.messages.listBySession(group).filter((m) => m.role === "user")).toHaveLength(1);
    second.db.close();
  });

  it("会话已归档时跳过并标 failed，不假装补跑成功", async () => {
    // 永远不返回的模型：模拟进程死在生成中途（请求挂住，谁也没完成）
    const hanging: LlmProvider = {
      id: "hang",
      async *chat() {
        await new Promise<void>(() => {});
        yield { type: "done", finishReason: "stop" };
      },
    };
    const first = makeHost({ provider: hanging });
    const primary = await createAgent(first.app, "小蓝");
    const zhou = await createAgent(first.app, "小周");
    const group = await createGroup(first.app, primary, [zhou]);
    void Promise.resolve(
      first.app.request(`/v1/sessions/${group}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "说点什么", clientMessageId: "p-archived" }),
      }),
    ).catch(() => {});
    await until(() => first.turnPlans.listRunning().length === 1, "计划已创建");
    const plan = first.turnPlans.listRunning()[0];
    // 直接软删会话（不走 DELETE 路由：那条路会 abort 正在跑的回合，测不到"重启后发现会话没了"）
    expect(first.sessions.archive(group)).toBe(true);

    const second = makeHost({ db: first.db, provider: slowProvider(10) });
    await until(() => second.turnPlans.get(plan?.id ?? "")?.status === "failed", "计划标 failed");
    second.db.close();
  });
});
