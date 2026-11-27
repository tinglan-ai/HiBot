import { describe, expect, it } from "vitest";
import { createMockProvider, type ChatRequest } from "@hibot/llm";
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

interface AgentDto {
  id: string;
  name: string;
  emoji: string;
  persona: string;
  model: string | null;
  updatedAt: number;
  sessionId: string | null;
  lastActiveAt: number | null;
  archivedAt?: number | null;
}

async function lister(app: ReturnType<typeof makeHost>["app"]): Promise<AgentDto[]> {
  const res = await app.request("/v1/agents", { headers: auth });
  const body = (await res.json()) as { agents: AgentDto[] };
  return body.agents;
}

describe("Bot 列表与创建", () => {
  it("开箱就有一个默认 Bot，否则用户连「跟谁聊」都不知道", async () => {
    const { app, db } = makeHost();
    const agents = await lister(app);
    expect(agents).toHaveLength(1);
    expect(agents[0]?.id).toBe("default");
    expect(agents[0]?.name).toBe("HiBot");
    db.close();
  });

  it("新建 Bot 后出现在列表里，且带上它的会话", async () => {
    const { app, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周", emoji: "🧑‍💻", persona: "冷静、爱较真的工程师" }),
    });
    expect(created.status).toBe(201);
    const agent = ((await created.json()) as { agent: AgentDto }).agent;
    expect(agent.persona).toContain("工程师");

    const sessionId = await createSession(app, agent.id);
    const agents = await lister(app);
    const found = agents.find((a) => a.id === agent.id);
    expect(found?.sessionId).toBe(sessionId);
    expect(found?.lastActiveAt).toBeGreaterThan(0);
    db.close();
  });

  it("重名被拒，且说清楚是哪个名字", async () => {
    const { app, db } = makeHost();
    await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    const dup = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    expect(dup.status).toBe(409);
    const problem = (await dup.json()) as { detail: string };
    expect(problem.detail).toContain("小周");
    db.close();
  });

  it("名字为空或过长被拒", async () => {
    const { app, db } = makeHost();
    for (const name of ["", "   ", "x".repeat(41)]) {
      const res = await app.request("/v1/agents", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name }),
      });
      expect(res.status, name).toBe(400);
    }
    db.close();
  });

  it("改名会保留其它字段", async () => {
    const { app, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周", emoji: "🧑‍💻", persona: "爱较真" }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;

    const patched = await app.request(`/v1/agents/${id}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ name: "老周" }),
    });
    expect(patched.status).toBe(200);
    const agent = ((await patched.json()) as { agent: AgentDto }).agent;
    expect(agent.name).toBe("老周");
    expect(agent.emoji).toBe("🧑‍💻");
    expect(agent.persona).toBe("爱较真");
    db.close();
  });

  it("带 expectedUpdatedAt 的保存是 CAS：过期请求 409，且不会改掉别人的修改", async () => {
    const { app, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周", persona: "旧人格" }),
    });
    const agent = ((await created.json()) as { agent: AgentDto }).agent;

    const stale = await app.request(`/v1/agents/${agent.id}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ name: "旧页面改的", expectedUpdatedAt: agent.updatedAt - 1 }),
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { detail: string }).detail).toContain("这个 Bot 刚在别处改过");
    expect((await lister(app)).find((a) => a.id === agent.id)?.name).toBe("小周");

    const ok = await app.request(`/v1/agents/${agent.id}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ name: "新名字", expectedUpdatedAt: agent.updatedAt }),
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { agent: AgentDto }).agent.name).toBe("新名字");
    db.close();
  });

  it("往不存在的 Bot 里开会话返回 404，不会造出孤儿会话", async () => {
    const { app, sessions, db } = makeHost();
    const res = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "ghost" }),
    });
    expect(res.status).toBe(404);
    expect(sessions.list()).toHaveLength(0);
    db.close();
  });
});

describe("人格与模型真的生效", () => {
  it("Bot 的人格进系统提示，模型也用这个 Bot 自己指定的", async () => {
    let captured: ChatRequest | undefined;
    const provider = createMockProvider((request) => {
      captured = request;
      return [
        { type: "text_delta", text: "收到" },
        { type: "done", finishReason: "stop" },
      ];
    });

    const { app, db } = makeHost({ provider });
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        name: "小周",
        persona: "你是后端工程师，说话带具体的命令和文件路径。",
        model: "glm-5.3",
      }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;
    const sessionId = await createSession(app, id);

    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "看看这个接口", clientMessageId: "p-1" }),
    });

    const system = captured?.messages[0];
    expect(system?.role).toBe("system");
    expect(system?.content).toContain("小周");
    expect(system?.content).toContain("后端工程师");
    // Bot 自己的模型优先于全局默认（全局这里是 mock-model）
    expect(captured?.model).toBe("glm-5.3");
    db.close();
  });

  it("没写人格时给一句保底设定，而不是裸奔", async () => {
    let captured: ChatRequest | undefined;
    const provider = createMockProvider((request) => {
      captured = request;
      return [{ type: "done", finishReason: "stop" }];
    });
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "在吗", clientMessageId: "p-2" }),
    });
    expect(captured?.messages[0]?.content).toContain("AI 同事");
    db.close();
  });
});
describe("归档与恢复", () => {
  it("归档后从列表消失，已归档里能找回来，聊天记录一起留着", async () => {
    const { app, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周", emoji: "🧑‍💻", persona: "爱较真" }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;
    const sessionId = await createSession(app, id);

    const archived = await app.request(`/v1/agents/${id}`, { method: "DELETE", headers: auth });
    expect(archived.status).toBe(200);
    expect((await archived.json()) as { archived: boolean }).toEqual({ archived: true });

    // 正常列表里没有了
    expect((await lister(app)).map((a) => a.id)).not.toContain(id);

    // 已归档里能找回来，且会话还在——"删掉一个 Bot"不该顺手抹掉聊天记录
    const res = await app.request("/v1/agents/archived", { headers: auth });
    const list = ((await res.json()) as { agents: AgentDto[] }).agents;
    const found = list.find((a) => a.id === id);
    expect(found?.name).toBe("小周");
    expect(found?.sessionId).toBe(sessionId);
    expect(found?.archivedAt).toBeGreaterThan(0);

    // 恢复后回到列表，人格也还在
    const restored = await app.request(`/v1/agents/${id}/restore`, { method: "POST", headers: auth });
    expect(restored.status).toBe(200);
    const back = ((await restored.json()) as { agent: AgentDto }).agent;
    expect(back.persona).toBe("爱较真");
    expect((await lister(app)).map((a) => a.id)).toContain(id);
    db.close();
  });

  it("默认 Bot 不能归档：重启会把它恢复回来，删了又回来更困惑", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/agents/default", { method: "DELETE", headers: auth });
    expect(res.status).toBe(409);
    expect((await lister(app)).map((a) => a.id)).toEqual(["default"]);
    db.close();
  });

  it("归档后建了同名 Bot，恢复旧的要 409，而不是替用户改名", async () => {
    const { app, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    const oldId = ((await created.json()) as { agent: AgentDto }).agent.id;
    await app.request(`/v1/agents/${oldId}`, { method: "DELETE", headers: auth });

    // 唯一索引只约束"未归档"的行，所以同名新 Bot 建得出来
    const again = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    expect(again.status).toBe(201);

    const restore = await app.request(`/v1/agents/${oldId}/restore`, { method: "POST", headers: auth });
    expect(restore.status).toBe(409);
    expect(((await restore.json()) as { detail: string }).detail).toContain("同名");
    db.close();
  });

  it("恢复一个不存在的归档 id 返回 404", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/agents/ghost/restore", { method: "POST", headers: auth });
    expect(res.status).toBe(404);
    db.close();
  });

  /**
   * A3：归档不只是"从列表里消失"，它名下的对话也不能再被直接读出来。
   *
   * 恢复之后同一个请求必须重新 200：收口靠判定，不靠删数据。
   */
  it("归档后直接读它会话的消息 403，恢复后同一个请求 200", async () => {
    const { app, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;
    const sessionId = await createSession(app, id);
    await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "在吗", clientMessageId: "arch-read-1" }),
    });
    const read = () => app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
    expect((await read()).status).toBe(200);

    expect((await app.request(`/v1/agents/${id}`, { method: "DELETE", headers: auth })).status).toBe(200);
    const blocked = await read();
    expect(blocked.status).toBe(403);
    const problem = (await blocked.json()) as { code?: string; detail?: string };
    expect(problem.code).toBe("AGENT_ARCHIVED");
    expect(problem.detail ?? "").toContain("已归档");

    expect((await app.request(`/v1/agents/${id}/restore`, { method: "POST", headers: auth })).status).toBe(200);
    const back = await read();
    expect(back.status).toBe(200);
    // 历史一条没少：403 是"现在不许读"，不是"已经删了"
    expect(JSON.stringify(await back.json())).toContain("在吗");
    db.close();
  });

  it("群聊里归档其中一只，历史照旧读得出来（一个都不剩才 403）", async () => {
    const { app, db } = makeHost();
    const owner = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "群主" }),
    });
    const ownerId = ((await owner.json()) as { agent: AgentDto }).agent.id;
    const guest = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "群友" }),
    });
    const guestId = ((await guest.json()) as { agent: AgentDto }).agent.id;
    const sessionId = await createSession(app, ownerId);
    expect(
      (
        await app.request(`/v1/sessions/${sessionId}/participants`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ agentId: guestId }),
        })
      ).status,
    ).toBe(200);

    // 归档群友：群主还在，这段历史仍然是群主的对话，不该被连坐锁死
    expect((await app.request(`/v1/agents/${guestId}`, { method: "DELETE", headers: auth })).status).toBe(200);
    expect((await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth })).status).toBe(200);

    // 群主也归档了：一个人都不剩，这时才 403
    expect((await app.request(`/v1/agents/${ownerId}`, { method: "DELETE", headers: auth })).status).toBe(200);
    expect((await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth })).status).toBe(403);
    db.close();
  });

  it("归档 Bot 会停掉它参与会话里正在跑的回合", async () => {
    const { app, bus, db } = makeHost({ provider: slowProvider(200) });
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "慢助手" }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;
    const sessionId = await createSession(app, id);

    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const started = Date.now();
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写篇长文", clientMessageId: "arch-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: message.part.delta"));

    expect((await app.request(`/v1/agents/${id}`, { method: "DELETE", headers: auth })).status).toBe(200);
    await pending;
    expect(Date.now() - started).toBeLessThan(1500);
    db.close();
  });

  it("归档 Bot 会过期它参与会话的待审批并删除断点，不能再续跑", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-arch", "delete_path", { path: "keep.txt", recursive: false }),
      textEvents("不该走到这里"),
    ]);
    const { app, bus, approvals, journal, db } = makeHost({ provider });
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "要归档的助手" }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;
    const sessionId = await createSession(app, id);

    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 keep.txt", clientMessageId: "arch-2" }),
    });
    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = /"approvalId":"([^"]+)"/.exec(all)?.[1];
    if (!approvalId) throw new Error("没找到 approvalId");
    expect(journal.getByApproval(approvalId)).toBeDefined();

    expect((await app.request(`/v1/agents/${id}`, { method: "DELETE", headers: auth })).status).toBe(200);
    await pending;

    expect(approvals.get(approvalId)?.status).toBe("expired");
    expect(journal.getByApproval(approvalId)).toBeUndefined();
    const list = await app.request("/v1/approvals", { headers: auth });
    const body = (await list.json()) as { approvals: Array<{ id: string }> };
    expect(body.approvals.map((a) => a.id)).not.toContain(approvalId);

    const decide = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decide.status).toBe(409);
    db.close();
  });
});

/** 以某个 Bot 的身份跑一次命令，返回它落库的工具卡状态 */
async function runCommandAs(
  app: ReturnType<typeof makeHost>["app"],
  messages: ReturnType<typeof makeHost>["messages"],
  agentId: string,
  clientMessageId: string,
): Promise<string | undefined> {
  const sessionId = await createSession(app, agentId);
  await app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ text: "跑个命令", clientMessageId }),
  });
  const card = messages
    .listBySession(sessionId)
    .flatMap((m) => m.parts)
    .filter((p) => p.kind === "tool_call")
    .map((p) => JSON.parse(p.content) as { status?: string });
  return card[0]?.status;
}

describe("Bot 的权限档位", () => {
  it("Bot 设成只读就真的只读——档位存了却不用等于没有", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-tier", "run_command", { command: "echo tier-check" }),
      textEvents("好"),
    ]);
    const { app, messages, db } = makeHost({ provider });
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "看客", tier: "readonly" }),
    });
    const id = ((await created.json()) as { agent: AgentDto }).agent.id;

    expect(await runCommandAs(app, messages, id, "tier-1")).toBe("denied");
    db.close();
  });

  it("Bot 的档位不能比全局更宽：全局只读时默认 Bot 仍是只读", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-tier2", "run_command", { command: "echo tier-check" }),
      textEvents("好"),
    ]);
    // 默认 Bot 在库里是 workspace；全局 readonly 必须压住它（档位只收紧不放大）
    const { app, messages, db } = makeHost({ provider, tier: "readonly" });
    expect(await runCommandAs(app, messages, "default", "tier-2")).toBe("denied");
    db.close();
  });
});

describe("最后活跃时间跟着消息走", () => {
  it("发一条消息后会话的 updatedAt 会前进，Bot 列表的顺序才说得通", async () => {
    const { app, sessions, db } = makeHost();
    const first = await createSession(app);
    const second = await createSession(app);

    const before = sessions.get(first)?.updatedAt ?? 0;
    await new Promise((r) => setTimeout(r, 5));
    await app.request(`/v1/sessions/${first}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "早", clientMessageId: "t-1" }),
    });

    expect(sessions.get(first)?.updatedAt).toBeGreaterThan(before);
    // 聊过的排在前面：这才是"最近"的含义
    expect(sessions.list().map((s) => s.id).indexOf(first)).toBeLessThan(
      sessions.list().map((s) => s.id).indexOf(second),
    );
    db.close();
  });
});
