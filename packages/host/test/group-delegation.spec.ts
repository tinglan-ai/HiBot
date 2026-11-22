import { describe, expect, it } from "vitest";
import type { LlmProvider } from "@hibot/llm";
import { auth, makeHost } from "./helpers.js";

/**
 * Bot→Bot 委派（US-036「写稿 → 审稿」的主线）。
 *
 * 这里盯五件事：第一条回复第一行开头的 @ 会把活交给同事；链式交接有尽头；
 * 不在行首的 @ 不触发；单轮最多 2 次（计数读库）；重启后委派回合补得回来、
 * 补出来的消息仍带委派标记。
 */

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  seq: number;
  authorAgentId: string | null;
  delegation?: { byAgentId: string; byName: string; reason: string } | null;
  parts: Array<{ kind: string; content: string }>;
}

interface CapturedCreated {
  type: string;
  message?: {
    authorAgentId: string | null;
    delegation?: { byAgentId: string; byName: string; reason: string } | null;
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${what}`);
}

function systemOf(request: { messages: Array<{ role: string; content: string }> }): string {
  return request.messages.find((m) => m.role === "system")?.content ?? "";
}

const isAgent = (system: string, name: string): boolean => system.includes(`你叫「${name}」`);

/**
 * 按系统提示里的身份决定回什么：并发/波次下调用顺序不固定，按名字路由才可复现。
 * seen 收下每次请求，用来断言"被委派者真的看到了交办它的那句话"。
 */
function namedProvider(
  replies: Record<string, string>,
  seen?: Array<{ system: string; contents: string[] }>,
): LlmProvider {
  return {
    id: "named",
    async *chat(request) {
      const system = systemOf(request);
      const name = Object.keys(replies).find((candidate) => isAgent(system, candidate));
      seen?.push({ system, contents: request.messages.map((m) => m.content) });
      yield { type: "text_delta", text: name === undefined ? "（没有匹配到身份）" : (replies[name] ?? "") };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

function capture(bus: ReturnType<typeof makeHost>["bus"]): CapturedCreated[] {
  const events: CapturedCreated[] = [];
  bus.subscribe({
    write: (chunk) => {
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        events.push(JSON.parse(line.slice("data: ".length)) as CapturedCreated);
      }
    },
    close: () => {},
  });
  return events;
}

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
    body: JSON.stringify({ agentId, participantIds, title: "委派群" }),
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

interface PlanAttemptRow {
  delegation_depth: number;
  delegated_by_agent_id: string | null;
  delegation_source_seq: number | null;
  attempt_id: string | null;
}

/** 一次 runReplies 的所有计划共用一个 attemptId（顺便断言"新计划 attempt 全部非空"）。 */
function attemptOf(host: ReturnType<typeof makeHost>, userMessageId: string): string {
  const rows = host.db
    .prepare("SELECT * FROM turn_plans WHERE user_message_id = ?")
    .all(userMessageId) as unknown as PlanAttemptRow[];
  expect(rows.length).toBeGreaterThan(0);
  const ids = new Set(rows.map((row) => row.attempt_id));
  expect(ids.size).toBe(1);
  const [id] = [...ids];
  expect(id).toBeTruthy();
  return id ?? "";
}

async function send(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
  text: string,
  clientMessageId: string,
): Promise<void> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ text, clientMessageId }),
  });
  expect(res.status).toBe(200);
}

describe("群聊委派：第一行开头的 @ 把活交给同事", () => {
  it("主 Bot @ 小周：小周接着跑一轮，第二条 assistant 带委派标记", async () => {
    const seen: Array<{ system: string; contents: string[] }> = [];
    const host = makeHost({
      provider: namedProvider(
        { HiBot: "@小周 帮我审一下这份稿子", 小周: "审好了，没问题" },
        seen,
      ),
    });
    const events = capture(host.bus);
    const zhou = await createAgent(host.app, "小周");
    const group = await createGroup(host.app, "default", [zhou]);

    await send(host.app, group, "@HiBot 你看下这个方案", "d-1");

    const shown = await listMessages(host.app, group);
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, "default", zhou]);
    // 初始回复不是委派：delegation 必须是 null，否则界面会给用户的话加一个假来源
    expect(shown[1]?.delegation).toBeNull();
    expect(shown[2]?.delegation).toEqual({
      byAgentId: "default",
      byName: "HiBot",
      reason: "@小周 帮我审一下这份稿子",
    });

    // 委派上限读库、按当前 attempt 计数：1 条 delegation_depth > 0
    const attemptId = attemptOf(host, shown[0]?.id ?? "");
    expect(host.turnPlans.countDelegatedForAttempt(attemptId)).toBe(1);
    const planRows = host.db
      .prepare("SELECT * FROM turn_plans WHERE user_message_id = ? AND delegation_depth > 0")
      .all(shown[0]?.id ?? "") as unknown as PlanAttemptRow[];
    expect(planRows).toHaveLength(1);
    expect(planRows[0]?.delegation_depth).toBe(1);
    expect(planRows[0]?.delegated_by_agent_id).toBe("default");
    expect(planRows[0]?.attempt_id).toBe(attemptId);
    // 来源 seq 就是委派者那条回复：恢复时靠它把上下文截到这里
    expect(planRows[0]?.delegation_source_seq).toBe(shown[1]?.seq);

    // 被委派者看到了交办它的那句话，系统提示里也有【委派】说明
    const zhouCall = seen.find((call) => isAgent(call.system, "小周"));
    expect(zhouCall?.system).toContain("【委派】同事「HiBot」把这件事交给你：@小周 帮我审一下这份稿子。");
    expect(zhouCall?.contents.join("\n")).toContain("「HiBot」：@小周 帮我审一下这份稿子");

    // message.created 事件也要带委派（界面不能等历史重拉才标出来）
    const created = events.filter((e) => e.type === "message.created" && e.message?.authorAgentId === zhou);
    expect(created[0]?.message?.delegation).toEqual({
      byAgentId: "default",
      byName: "HiBot",
      reason: "@小周 帮我审一下这份稿子",
    });
    host.db.close();
  });

  it("链式 A→B→C：C 再 @A 不再产生消息（已说过），委派计划共 2 条", async () => {
    const host = makeHost({
      provider: namedProvider({
        HiBot: "@小周 帮我审一下这份稿子",
        小周: "@小李 你也帮忙看一下",
        小李: "@HiBot 我看完了，没问题",
      }),
    });
    const zhou = await createAgent(host.app, "小周");
    const li = await createAgent(host.app, "小李");
    const group = await createGroup(host.app, "default", [zhou, li]);

    await send(host.app, group, "@HiBot 走一遍写稿审稿", "d-chain");

    const shown = await listMessages(host.app, group);
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, "default", zhou, li]);
    expect(shown[2]?.delegation?.byAgentId).toBe("default");
    expect(shown[3]?.delegation?.byAgentId).toBe(zhou);
    // 小李回 @HiBot：HiBot 已经说过话，不能再被拉回来
    expect(host.turnPlans.countDelegatedForAttempt(attemptOf(host, shown[0]?.id ?? ""))).toBe(2);
    host.db.close();
  });

  it("第一行中间的 @ 不触发委派", async () => {
    const host = makeHost({
      provider: namedProvider({ HiBot: "我觉得可以 @小周 你看", 小周: "我不该被叫到" }),
    });
    const zhou = await createAgent(host.app, "小周");
    const group = await createGroup(host.app, "default", [zhou]);

    await send(host.app, group, "@HiBot 看下", "d-mid");

    const shown = await listMessages(host.app, group);
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, "default"]);
    host.db.close();
  });

  it("第二行的 @ 不触发委派", async () => {
    const host = makeHost({
      provider: namedProvider({ HiBot: "先说一句\n@小周 你看", 小周: "我不该被叫到" }),
    });
    const zhou = await createAgent(host.app, "小周");
    const group = await createGroup(host.app, "default", [zhou]);

    await send(host.app, group, "@HiBot 看下", "d-second-line");

    const shown = await listMessages(host.app, group);
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, "default"]);
    host.db.close();
  });

  it("单轮最多 2 次：第三条委派被上限挡住，被叫的人一条都不回", async () => {
    const host = makeHost({
      provider: namedProvider({
        HiBot: "@小周 来",
        小周: "@小李 来",
        小李: "@小赵 来",
        小赵: "我不该被叫到",
      }),
    });
    const zhou = await createAgent(host.app, "小周");
    const li = await createAgent(host.app, "小李");
    const zhao = await createAgent(host.app, "小赵");
    const group = await createGroup(host.app, "default", [zhou, li, zhao]);

    await send(host.app, group, "@HiBot 开始", "d-limit");

    const shown = await listMessages(host.app, group);
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, "default", zhou, li]);
    expect(host.turnPlans.countDelegatedForAttempt(attemptOf(host, shown[0]?.id ?? ""))).toBe(2);
    host.db.close();
  });

  it("旧 attempt 留下的 2 条委派计划不挡新 attempt：重试照样能委派", async () => {
    const host = makeHost({
      provider: namedProvider({
        HiBot: "@小周 来",
        小周: "好的，我来",
      }),
    });
    const zhou = await createAgent(host.app, "小周");
    const group = await createGroup(host.app, "default", [zhou]);
    // 只让主 Bot 回：重试的「该回人数」才是 1，否则上一条完整回复会把重试判成 409
    const patched = await host.app.request(`/v1/sessions/${group}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ replyPolicy: "primary" }),
    });
    expect(patched.status).toBe(200);

    // 上一轮 attempt 留下的现场：同一条用户消息、2 条委派计划（模拟旧 attempt 的残留）
    const user = host.messages.append({ sessionId: group, role: "user", clientMessageId: "r-attempt" }).message;
    host.messages.appendPart({ messageId: user.id, kind: "text", content: "大家看下" });
    for (const responder of ["zhou", "default"]) {
      host.turnPlans.create({
        sessionId: group,
        userMessageId: user.id,
        attemptId: "old-attempt",
        responderIds: [responder],
        delegationDepth: 1,
      });
    }

    // 真路由重试：新 attempt 若还按 user_message_id 数，这里会看到 2 条旧委派、一次都委派不了
    const retried = await host.app.request(`/v1/sessions/${group}/messages/${user.id}/retry`, {
      method: "POST",
      headers: auth,
    });
    expect(retried.status).toBe(200);

    const shown = await listMessages(host.app, group);
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, "default", zhou]);

    const rows = host.db
      .prepare("SELECT attempt_id, delegation_depth FROM turn_plans WHERE user_message_id = ? ORDER BY rowid ASC")
      .all(user.id) as Array<{ attempt_id: string | null; delegation_depth: number }>;
    expect(rows.filter((row) => row.attempt_id === "old-attempt")).toHaveLength(2);
    const fresh = rows.filter((row) => row.attempt_id !== "old-attempt");
    expect(fresh).toHaveLength(2);
    const freshAttemptIds = new Set(fresh.map((row) => row.attempt_id));
    expect(freshAttemptIds.size).toBe(1);
    const freshAttempt = [...freshAttemptIds][0];
    expect(freshAttempt).toBeTruthy();
    expect(host.turnPlans.countDelegatedForAttempt(freshAttempt ?? "")).toBe(1);
    // 旧口径合计 3 条（2 旧 + 1 新）：旧计划还在库里，但不再占新 attempt 的额度
    expect(host.turnPlans.countDelegatedForUserMessage(user.id)).toBe(3);
    host.db.close();
  });
});

describe("群聊委派：重启恢复", () => {
  it("delegated plan 停在 running：恢复后消息带委派标记，上下文能看到委派者、看不到同波半截", async () => {
    const first = makeHost({ provider: namedProvider({ HiBot: "第一轮", 小周: "第一轮" }) });
    const zhou = await createAgent(first.app, "小周");
    const other = await createAgent(first.app, "小李");
    const group = await createGroup(first.app, "default", [zhou, other]);

    const user = first.messages.append({ sessionId: group, role: "user", clientMessageId: "r-1" }).message;
    first.messages.appendPart({ messageId: user.id, kind: "text", content: "你俩商量一下" });
    const source = first.messages.append({ sessionId: group, role: "assistant", authorAgentId: "default" }).message;
    first.messages.appendPart({
      messageId: source.id,
      kind: "text",
      content: "@小周 帮我审一下这份稿子",
    });
    // 同波其他人的半截输出：委派回合不该看到它（上界是委派者那条回复的 seq）
    const noise = first.messages.append({ sessionId: group, role: "assistant", authorAgentId: other }).message;
    first.messages.appendPart({ messageId: noise.id, kind: "text", content: "另一个同事的半截草稿" });

    const plan = first.turnPlans.create({
      sessionId: group,
      userMessageId: user.id,
      responderIds: [zhou],
      delegationDepth: 1,
      delegatedByAgentId: "default",
      delegationReason: "@小周 帮我审一下这份稿子",
      delegationSourceSeq: source.seq,
    });

    const seen: Array<{ system: string; contents: string[] }> = [];
    const second = makeHost({
      db: first.db,
      provider: namedProvider({ 小周: "收到，我来审" }, seen),
    });
    await until(
      () =>
        second.messages
          .listBySession(group)
          .some((m) => m.authorAgentId === zhou && m.parts.some((p) => p.content.includes("收到，我来审"))),
      "委派计划补跑完成",
    );

    const shown = await listMessages(second.app, group);
    const reply = shown.find((m) => m.authorAgentId === zhou && m.parts.some((p) => p.content.includes("收到，我来审")));
    expect(reply?.delegation).toEqual({
      byAgentId: "default",
      byName: "HiBot",
      reason: "@小周 帮我审一下这份稿子",
    });
    expect(second.turnPlans.get(plan.id)?.status).toBe("done");

    const resumeCall = seen.find((call) => isAgent(call.system, "小周"));
    expect(resumeCall?.system).toContain("【委派】同事「HiBot」把这件事交给你：");
    expect(resumeCall?.contents.join("\n")).toContain("「HiBot」：@小周 帮我审一下这份稿子");
    // 上界是委派者那条回复：之后那条"同波半截"不能进上下文
    expect(resumeCall?.contents.join("\n")).not.toContain("另一个同事的半截草稿");
    second.db.close();
  });
});
