import { describe, expect, it } from "vitest";
import { createMockProvider, type ChatRequest } from "@hibot/llm";
import { auth, createSession, makeHost } from "./helpers.js";

interface AgentDto {
  id: string;
  name: string;
  emoji: string;
  persona: string;
  model: string | null;
  sessionId: string | null;
  lastActiveAt: number | null;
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
