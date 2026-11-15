import { describe, expect, it } from "vitest";
import { auth, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";

interface SessionDto {
  id: string;
  agentId: string;
  title: string | null;
  participants: string[];
}

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  authorAgentId: string | null;
  parts: Array<{ kind: string; content: string }>;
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
): Promise<SessionDto> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId, participantIds, title: "周会" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { session: SessionDto };
  return body.session;
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { messages: MessageDto[] };
  return body.messages;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("群聊：一队同事在一个对话里", () => {
  it("发一句话，参与者依次各自回复，用户消息只落一次", async () => {
    const { app, db } = makeHost({
      provider: scriptedProvider([textEvents("我是 HiBot"), textEvents("我是小周")]),
    });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);
    expect(group.participants).toEqual(["default", zhou]);

    const res = await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "大家看下这个方案", clientMessageId: "c-1" }),
    });
    expect(res.status).toBe(200);

    const messages = await listMessages(app, group.id);
    // 一条提问 + 两条各自回复。如果每个 Bot 各写一遍用户消息，这里会是 4 条
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(messages[0]?.authorAgentId).toBeNull();
    expect(messages[1]?.authorAgentId).toBe("default");
    expect(messages[2]?.authorAgentId).toBe(zhou);
    db.close();
  });

  it("群聊出现在每个参与者的对话列表里", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);

    const mine = await app.request("/v1/sessions?agentId=default", { headers: auth });
    const mineBody = (await mine.json()) as { sessions: SessionDto[] };
    expect(mineBody.sessions.map((s) => s.id)).toContain(group.id);

    // 关键：从"小周"的视角也能找到这个群，否则它在群里说过话却翻不到
    const theirs = await app.request(`/v1/sessions?agentId=${zhou}`, { headers: auth });
    const theirsBody = (await theirs.json()) as { sessions: SessionDto[] };
    expect(theirsBody.sessions.map((s) => s.id)).toContain(group.id);
    expect(theirsBody.sessions[0]?.participants).toEqual(["default", zhou]);
    db.close();
  });

  it("把不存在或已归档的 Bot 拉进群会被拒绝", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const res = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default", participantIds: ["nobody"] }),
    });
    expect(res.status).toBe(404);
    db.close();
  });

  it("同一个 clientMessageId 重发：整群只跑一轮，返回 409", async () => {
    const { app, db } = makeHost({
      provider: scriptedProvider([textEvents("A"), textEvents("B")]),
    });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);
    const body = JSON.stringify({ text: "在吗", clientMessageId: "c-dup" });

    const first = await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body,
    });
    expect(first.status).toBe(200);

    const again = await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body,
    });
    // 重发会再执行一遍工具（写/删是真实副作用），必须明确拒绝
    expect(again.status).toBe(409);
    const messages = await listMessages(app, group.id);
    expect(messages).toHaveLength(3);
    db.close();
  });

  it("群聊里的审批记得发起人：待办与历史都写对了名字", async () => {
    const { app, db, approvals } = makeHost({
      provider: scriptedProvider([
        textEvents("我先看看"),
        toolCallEvents("c-1", "delete_path", { path: "note.txt" }),
        textEvents("那我不删了"),
      ]),
    });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);

    // 不 await：B 会停在审批上等用户决定
    const sending = app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "把 note.txt 删了", clientMessageId: "c-approve" }),
    });

    const deadline = Date.now() + 5000;
    let pending = approvals.listPendingAll()[0];
    while (pending === undefined && Date.now() < deadline) {
      await sleep(20);
      pending = approvals.listPendingAll()[0];
    }
    expect(pending).toBeDefined();
    // 这是"小周"（第二只 Bot）发起的，不是会话主 Bot「HiBot」
    expect(pending?.agentId).toBe(zhou);

    const pendingRes = await app.request("/v1/approvals", { headers: auth });
    const pendingBody = (await pendingRes.json()) as {
      approvals: Array<{ agentId: string | null; agentName?: string | null }>;
    };
    expect(pendingBody.approvals[0]?.agentId).toBe(zhou);
    expect(pendingBody.approvals[0]?.agentName).toBe("小周");

    const decided = await app.request(`/v1/approvals/${pending?.id ?? ""}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decided.status).toBe(200);
    await sending;

    // 拒绝后进历史，仍然写着是小周想删的
    const history = await app.request("/v1/approvals/history", { headers: auth });
    const historyBody = (await history.json()) as {
      approvals: Array<{ agentName?: string | null; status: string }>;
    };
    expect(historyBody.approvals[0]?.agentName).toBe("小周");
    expect(historyBody.approvals[0]?.status).toBe("denied");
    db.close();
  });

describe("群成员：加人、退群", () => {
  it("加人后新成员出现在参与者里，他自己的对话列表也能找到这个群；重复加不重复插行", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const zhou = await createAgent(app, "小周");
    const li = await createAgent(app, "小李");
    const group = await createGroup(app, "default", [zhou]);

    const res = await app.request(`/v1/sessions/${group.id}/participants`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: li }),
    });
    expect(res.status).toBe(200);
    const added = (await res.json()) as { session: SessionDto };
    // 主 Bot 永远排第一，新人接在后面
    expect(added.session.participants).toEqual(["default", zhou, li]);

    const theirs = await app.request(`/v1/sessions?agentId=${li}`, { headers: auth });
    const theirsBody = (await theirs.json()) as { sessions: SessionDto[] };
    expect(theirsBody.sessions.map((s) => s.id)).toContain(group.id);

    const again = await app.request(`/v1/sessions/${group.id}/participants`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: li }),
    });
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as { session: SessionDto };
    expect(againBody.session.participants).toEqual(["default", zhou, li]);
    db.close();
  });

  it("加不存在的 / 已归档的 Bot 都是 404", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const group = await createGroup(app, "default", []);
    const gone = await createAgent(app, "老李");
    expect((await app.request(`/v1/agents/${gone}`, { method: "DELETE", headers: auth })).status).toBe(200);

    for (const agentId of ["nobody", gone]) {
      const res = await app.request(`/v1/sessions/${group.id}/participants`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ agentId }),
      });
      expect(res.status, agentId).toBe(404);
    }
    db.close();
  });

  it("群里最多 12 个人：第 13 个 409，且参与者一行都不多", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    // 主 Bot + 11 个 = 12 人满员
    const members: string[] = [];
    for (let i = 0; i < 11; i += 1) members.push(await createAgent(app, `同事${i}`));
    const group = await createGroup(app, "default", members);
    expect(group.participants).toHaveLength(12);

    const extra = await createAgent(app, "第十三个");
    const res = await app.request(`/v1/sessions/${group.id}/participants`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: extra }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()) as { code: string }).toMatchObject({ code: "CONFLICT" });

    const read = await app.request(`/v1/sessions/${group.id}`, { headers: auth });
    const { session } = (await read.json()) as { session: SessionDto };
    expect(session.participants).toHaveLength(12);
    db.close();
  });

  it("退群后它消失，主 Bot 退不了，不在群里的人 404", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("好")]) });
    const zhou = await createAgent(app, "小周");
    const stranger = await createAgent(app, "路人");
    const group = await createGroup(app, "default", [zhou]);

    const removed = await app.request(`/v1/sessions/${group.id}/participants/${zhou}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(removed.status).toBe(200);
    const removedBody = (await removed.json()) as { session: SessionDto };
    expect(removedBody.session.participants).toEqual(["default"]);

    // 主 Bot 是会话归属，退不了
    const primary = await app.request(`/v1/sessions/${group.id}/participants/default`, {
      method: "DELETE",
      headers: auth,
    });
    expect(primary.status).toBe(409);

    for (const agentId of [zhou, stranger]) {
      const res = await app.request(`/v1/sessions/${group.id}/participants/${agentId}`, {
        method: "DELETE",
        headers: auth,
      });
      expect(res.status, agentId).toBe(404);
    }
    db.close();
  });
});

describe("群聊的 @ 点名", () => {
  it("点谁只谁回，其他人不抢答", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("小周的回答")]) });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);

    const res = await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "@小周 你看下这个方案", clientMessageId: "m-1" }),
    });
    expect(res.status).toBe(200);

    const messages = await listMessages(app, group.id);
    // 只有一条回复，作者是小周；主 Bot 一个字都没说
    expect(messages.map((m) => m.authorAgentId)).toEqual([null, zhou]);
    expect(messages[1]?.parts.some((p) => p.content.includes("小周的回答"))).toBe(true);
    db.close();
  });

  it("@小周你好（后面不加空格）也认得出：中文里没人会在 @ 后补空格", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("在")]) });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);

    await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "@小周你好，看下这个", clientMessageId: "m-nospace" }),
    });
    const messages = await listMessages(app, group.id);
    expect(messages.map((m) => m.authorAgentId)).toEqual([null, zhou]);
    db.close();
  });

  it("点错名字（名单里没有）时全员回：猜错一个人都不叫，比全员回答更让人困惑", async () => {
    const { app, db } = makeHost({
      provider: scriptedProvider([textEvents("第一个"), textEvents("第二个")]),
    });
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, "default", [zhou]);

    await app.request(`/v1/sessions/${group.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "@小王 在吗", clientMessageId: "m-2" }),
    });
    const messages = await listMessages(app, group.id);
    expect(messages.map((m) => m.authorAgentId)).toEqual([null, "default", zhou]);
    db.close();
  });
});

  it("单聊仍然是原来那样：只有一只 Bot 回复，署名是它", async () => {
    const { app, db } = makeHost({ provider: scriptedProvider([textEvents("在的")]) });
    const create = await app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: "default" }),
    });
    const { session } = (await create.json()) as { session: SessionDto };
    expect(session.participants).toEqual(["default"]);

    await app.request(`/v1/sessions/${session.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "你好", clientMessageId: "solo-1" }),
    });
    const messages = await listMessages(app, session.id);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[1]?.authorAgentId).toBe("default");
    db.close();
  });
});
