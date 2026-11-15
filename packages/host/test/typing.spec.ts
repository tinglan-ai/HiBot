import { describe, expect, it } from "vitest";
import type { LlmProvider } from "@hibot/llm";
import { auth, createSession, makeHost, scriptedProvider, slowProvider, textEvents } from "./helpers.js";

interface ParsedEvent {
  type: string;
  seq: number;
  sessionId?: string;
  agentId?: string;
  active?: boolean;
  messageId?: string;
  message?: {
    id: string;
    role: string;
    authorAgentId: string | null;
    parts: Array<{ kind: string; content: string }>;
  };
}

/** 收集事件总线推出来的每一帧；SSE 的注释帧（: connected）没有 data 行，自然被跳过。 */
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

async function createAgent(app: ReturnType<typeof makeHost>["app"], name: string): Promise<string> {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { agent: { id: string } };
  return body.agent.id;
}

async function createGroup(
  app: ReturnType<typeof makeHost>["app"],
  agentId: string,
  participantIds: string[],
): Promise<string> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId, participantIds, title: "周会" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { session: { id: string } };
  return body.session.id;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("正在输入指示", () => {
  it("群聊里每只 Bot 都发一对 true/false，且 true 在 message.created 前、false 在 completed 后", async () => {
    const { app, bus, db } = makeHost({
      provider: scriptedProvider([textEvents("我是 HiBot"), textEvents("我是小周")]),
    });
    const zhou = await createAgent(app, "小周");
    const groupId = await createGroup(app, "default", [zhou]);
    const events = capture(bus);

    const res = await app.request(`/v1/sessions/${groupId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "大家看下这个方案", clientMessageId: "typing-1" }),
    });
    expect(res.status).toBe(200);

    const typing = events.filter((e) => e.type === "agent.typing");
    // 两只 Bot 各一对，一帧不多一帧不少
    expect(typing).toHaveLength(4);

    for (const agentId of ["default", zhou]) {
      const mine = typing.filter((e) => e.agentId === agentId);
      expect(mine.map((e) => e.active)).toEqual([true, false]);

      const created = events.find(
        (e) =>
          e.type === "message.created" &&
          e.message?.role === "assistant" &&
          e.message.authorAgentId === agentId,
      );
      expect(created, `${agentId} 的 message.created`).toBeDefined();
      const completed = events.find(
        (e) => e.type === "message.completed" && e.messageId === created?.message?.id,
      );
      expect(completed, `${agentId} 的 message.completed`).toBeDefined();

      const trueAt = events.indexOf(mine[0]!);
      const falseAt = events.indexOf(mine[1]!);
      expect(trueAt).toBeLessThan(events.indexOf(created!));
      expect(falseAt).toBeGreaterThan(events.indexOf(completed!));
    }
    db.close();
  });

  it("用户点停止也灭灯：不能把正在输入永远留在界面上", async () => {
    const { app, bus, db } = makeHost({ provider: slowProvider(100) });
    const sessionId = await createSession(app);
    const events = capture(bus);

    const sending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写长一点", clientMessageId: "typing-stop" }),
    });
    const deadline = Date.now() + 5000;
    while (
      !events.some((e) => e.type === "agent.typing" && e.active === true) &&
      Date.now() < deadline
    ) {
      await sleep(10);
    }

    const interrupted = await app.request(`/v1/sessions/${sessionId}/interrupt`, {
      method: "POST",
      headers: auth,
    });
    expect(interrupted.status).toBe(200);
    await sending;

    const typing = events.filter((e) => e.type === "agent.typing");
    expect(typing.map((e) => e.active)).toEqual([true, false]);
    db.close();
  });

  it("模型网关报错也灭灯", async () => {
    const failing: LlmProvider = {
      id: "failing",
      async *chat() {
        // 说到一半网关断了：比一开始就抛更接近真实故障，也顺带证明半截消息不会卡住指示器
        yield { type: "text_delta", text: "写到一半" };
        throw new Error("网关挂了");
      },
    };
    const { app, bus, db } = makeHost({ provider: failing });
    const sessionId = await createSession(app);
    const events = capture(bus);

    // Hono 对未捕获异常可能抛也可能回 500；两种都算这一轮失败，重点看 typing 有没有收尾
    try {
      const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "你好", clientMessageId: "typing-fail" }),
      });
      expect(res.status).toBe(500);
    } catch {
      /* 抛出来同样说明这一轮失败了 */
    }

    const typing = events.filter((e) => e.type === "agent.typing");
    expect(typing.map((e) => e.active)).toEqual([true, false]);
    db.close();
  });
});

describe("成员变动系统提示", () => {
  it("加人、退群各写一条 role=system 的提示；重复加人不写", async () => {
    const { app, bus, messages, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const zhou = await createAgent(app, "小周");
    const groupId = await createGroup(app, "default", []);
    const events = capture(bus);

    const addBody = JSON.stringify({ agentId: zhou });
    const added = await app.request(`/v1/sessions/${groupId}/participants`, {
      method: "POST",
      headers: auth,
      body: addBody,
    });
    expect(added.status).toBe(200);

    const systemEvents = (): ParsedEvent[] =>
      events.filter((e) => e.type === "message.created" && e.message?.role === "system");
    expect(systemEvents()).toHaveLength(1);
    expect(systemEvents()[0]?.message?.authorAgentId).toBeNull();
    expect(systemEvents()[0]?.message?.parts.map((p) => p.content).join("")).toBe("小周 加入了群聊");

    // 幂等分支：已经在群里了，不能再写一条"小周 加入了群聊"
    const again = await app.request(`/v1/sessions/${groupId}/participants`, {
      method: "POST",
      headers: auth,
      body: addBody,
    });
    expect(again.status).toBe(200);
    expect(systemEvents()).toHaveLength(1);

    const removed = await app.request(`/v1/sessions/${groupId}/participants/${zhou}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(removed.status).toBe(200);
    expect(systemEvents()).toHaveLength(2);
    expect(systemEvents()[1]?.message?.parts.map((p) => p.content).join("")).toBe("小周 离开了群聊");

    // 刷新历史（切会话/重启）也看得到，才算真的落库了
    const persisted = messages
      .listBySession(groupId)
      .filter((m) => m.role === "system")
      .map((m) => m.parts.map((p) => p.content).join(""));
    expect(persisted).toEqual(["小周 加入了群聊", "小周 离开了群聊"]);
    db.close();
  });

  it("系统提示在 Markdown 导出里是引用块，不会消失", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const zhou = await createAgent(app, "小周");
    const groupId = await createGroup(app, "default", []);
    await app.request(`/v1/sessions/${groupId}/participants`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: zhou }),
    });

    const res = await app.request(`/v1/sessions/${groupId}/export`, { headers: auth });
    expect(res.status).toBe(200);
    const markdown = await res.text();
    expect(markdown).toContain("> 小周 加入了群聊");
    db.close();
  });
});
