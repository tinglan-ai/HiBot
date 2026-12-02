import { describe, expect, it } from "vitest";
import { SearchResponseWithTitles } from "@hibot/protocol";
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

type App = ReturnType<typeof makeHost>["app"];

interface SessionDto {
  id: string;
  agentId: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

interface SearchHitDto {
  sessionId: string;
  agentId: string;
  title: string | null;
  messageId: string;
  role: string;
  snippet: string;
  createdAt: number;
}

/** 拼查询串：中文必须编码，否则 fetch 会在 URL 校验处直接抛 */
function qs(query: string, rest = ""): string {
  return `q=${encodeURIComponent(query)}${rest}`;
}

async function search(app: App, query: string): Promise<Response> {
  return app.request(`/v1/search?${query}`, { headers: auth });
}

async function hits(app: App, query: string): Promise<SearchHitDto[]> {
  const res = await search(app, query);
  expect(res.status).toBe(200);
  return ((await res.json()) as { hits: SearchHitDto[] }).hits;
}

async function send(
  app: App,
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

async function rename(app: App, sessionId: string, title: unknown): Promise<Response> {
  return app.request(`/v1/sessions/${sessionId}`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ title }),
  });
}

async function remove(app: App, sessionId: string): Promise<Response> {
  return app.request(`/v1/sessions/${sessionId}`, { method: "DELETE", headers: auth });
}

async function liveSessionIds(app: App): Promise<string[]> {
  const res = await app.request("/v1/sessions?agentId=default", { headers: auth });
  return ((await res.json()) as { sessions: SessionDto[] }).sessions.map((s) => s.id);
}

describe("单个会话摘要", () => {
  it("返回标题与参与者：重启后按 agent.sessionId 恢复靠它补顶栏与群成员", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    await rename(app, sessionId, "周会");
    const res = await app.request(`/v1/sessions/${sessionId}`, { headers: auth });
    expect(res.status).toBe(200);
    const { session } = (await res.json()) as {
      session: SessionDto & { participants: string[] };
    };
    expect(session.id).toBe(sessionId);
    expect(session.title).toBe("周会");
    expect(session.participants).toEqual(["default"]);
    db.close();
  });

  it("不存在或已删的都 404：软删之后点开旧链接不能接着聊", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    expect((await app.request("/v1/sessions/nope", { headers: auth })).status).toBe(404);
    expect((await app.request(`/v1/sessions/${sessionId}`, { method: "DELETE", headers: auth })).status).toBe(200);
    expect((await app.request(`/v1/sessions/${sessionId}`, { headers: auth })).status).toBe(404);
    db.close();
  });
});

describe("重命名会话", () => {
  it("改标题后返回新会话，列表与库里都跟着变（标题先 trim）", async () => {
    const { app, sessions, db } = makeHost();
    const sessionId = await createSession(app);

    const res = await rename(app, sessionId, "  预算复盘  ");
    expect(res.status).toBe(200);
    const { session } = (await res.json()) as { session: SessionDto };
    expect(session.id).toBe(sessionId);
    expect(session.title).toBe("预算复盘");
    expect(session.deletedAt).toBeNull();

    expect(sessions.get(sessionId)?.title).toBe("预算复盘");
    const list = await app.request("/v1/sessions?agentId=default", { headers: auth });
    const listed = ((await list.json()) as { sessions: SessionDto[] }).sessions;
    expect(listed.find((s) => s.id === sessionId)?.title).toBe("预算复盘");
    db.close();
  });

  it("空标题与全是空格都 400：等于没名字", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    for (const title of ["", "   ", "长".repeat(101), 5]) {
      const res = await rename(app, sessionId, title);
      expect(res.status, String(title)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION_FAILED");
    }
    db.close();
  });

  it("不存在的会话 404，不会建出一条新会话", async () => {
    const { app, db } = makeHost();
    const res = await rename(app, "ghost", "随便起个名");
    expect(res.status).toBe(404);
    expect(await liveSessionIds(app)).toEqual([]);
    db.close();
  });

  it("已删的会话不能改名（404），名字也保持原样", async () => {
    const { app, sessions, db } = makeHost();
    const sessionId = await createSession(app);
    await rename(app, sessionId, "先起个名");
    expect((await remove(app, sessionId)).status).toBe(200);

    const res = await rename(app, sessionId, "删了还想改");
    expect(res.status).toBe(404);
    expect(sessions.get(sessionId)?.title).toBe("先起个名");
    db.close();
  });
});

describe("删除会话（软删）", () => {
  it("删除后列表没有、消息接口 404，但会话与消息还在库里（审计的 CASCADE 不会触发）", async () => {
    const { app, sessions, messages, db } = makeHost();
    const sessionId = await createSession(app);
    await send(app, sessionId, "这句话要留作证据", "d-1");

    const del = await remove(app, sessionId);
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ archived: true });

    expect(await liveSessionIds(app)).not.toContain(sessionId);
    const read = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
    expect(read.status).toBe(404);
    const sendAgain = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删了还能聊吗", clientMessageId: "d-2" }),
    });
    expect(sendAgain.status).toBe(404);

    // 软删的全部意义在这儿：记录还在，硬删会把审计与消息一起 CASCADE 掉
    expect(sessions.get(sessionId)?.deletedAt).toBeGreaterThan(0);
    expect(messages.listBySession(sessionId).length).toBeGreaterThan(0);

    // 再删一次是 404：已经删了，不该再报一次成功
    expect((await remove(app, sessionId)).status).toBe(404);
    db.close();
  });

  it("删除不存在的会话 404", async () => {
    const { app, db } = makeHost();
    expect((await remove(app, "ghost")).status).toBe(404);
    db.close();
  });

  it("删除会话会停掉正在跑的慢回合，而不是让它继续写同一个会话", async () => {
    const { app, bus, db } = makeHost({ provider: slowProvider(200) });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const started = Date.now();
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "写篇长文", clientMessageId: "del-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: message.part.delta"));

    expect((await remove(app, sessionId)).status).toBe(200);
    await pending;
    // 200 × 20ms ≈ 4s；删除生效的话回合应该立刻收尾
    expect(Date.now() - started).toBeLessThan(1500);
    db.close();
  });

  it("删除会话会过期待审批并清掉断点：审批列表不再出现，也不能续跑", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-del", "delete_path", { path: "keep.txt", recursive: false }),
      textEvents("不该走到这里"),
    ]);
    const { app, bus, approvals, journal, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删掉 keep.txt", clientMessageId: "del-2" }),
    });
    const all = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = /"approvalId":"([^"]+)"/.exec(all)?.[1];
    if (!approvalId) throw new Error("没找到 approvalId");
    expect(journal.getByApproval(approvalId), "删除前断点应存在").toBeDefined();

    expect((await remove(app, sessionId)).status).toBe(200);
    await pending;

    expect(approvals.get(approvalId)?.status).toBe("expired");
    expect(journal.getByApproval(approvalId), "断点不能留到重启后偷偷执行").toBeUndefined();
    const list = await app.request("/v1/approvals", { headers: auth });
    const body = (await list.json()) as { approvals: Array<{ id: string }> };
    expect(body.approvals.map((a) => a.id)).not.toContain(approvalId);

    const decide = await app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decide.status).toBe(409);
    expect(((await decide.json()) as { code: string }).code).toBe("APPROVAL_ALREADY_DECIDED");
    db.close();
  });
});

describe("搜索消息", () => {
  it("scope=titles 只返回标题，scope=all 同时返回标题和消息", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    await rename(app, sessionId, "预算复盘标题");
    await send(app, sessionId, "讨论预算执行", "scope-1");
    const titles = await search(app, qs("预算", "&agentId=default&scope=titles"));
    expect(await titles.json()).toMatchObject({ hits: [], sessions: [{ sessionId, title: "预算复盘标题", score: 1 }] });
    const all = await search(app, qs("预算", "&agentId=default&scope=all"));
    const allBody = SearchResponseWithTitles.parse(await all.json());
    expect(allBody.hits.length).toBeGreaterThan(0);
    expect(allBody.sessions).toHaveLength(1);
    db.close();
  });

  it("用户与助手消息都命中，片段带关键词，标题与 Bot 一起返回", async () => {
    const provider = scriptedProvider([textEvents("预算按人头分就行")]);
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    // 先起名：自动标题只在标题为空时生效，这里要断言的就是用户起的名字
    expect((await rename(app, sessionId, "预算那件事")).status).toBe(200);
    await send(app, sessionId, "帮我看看第三季度的预算", "s-1");

    const found = await hits(app, qs("预算", "&agentId=default"));
    expect(found).toHaveLength(2);
    expect(found.map((h) => h.role)).toEqual(["assistant", "user"]);
    for (const hit of found) {
      expect(hit.snippet).toContain("预算");
      expect(hit.title).toBe("预算那件事");
      expect(hit.sessionId).toBe(sessionId);
      expect(hit.agentId).toBe("default");
      expect(hit.createdAt).toBeGreaterThan(0);
    }
    db.close();
  });

  it("已删会话的命中不返回：删掉的对话不该在搜索里冒出来", async () => {
    const provider = scriptedProvider([textEvents("预算我记下了")]);
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    await send(app, sessionId, "预算这件事", "s-2");
    expect((await hits(app, qs("预算", "&agentId=default"))).length).toBeGreaterThan(0);

    expect((await remove(app, sessionId)).status).toBe(200);
    expect(await hits(app, qs("预算", "&agentId=default"))).toEqual([]);
    db.close();
  });

  it("按 Bot 过滤：别的 Bot 说过同样的话不会串进来", async () => {
    const provider = scriptedProvider([textEvents("预算我来管")]);
    const { app, db } = makeHost({ provider });
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    const otherAgentId = ((await created.json()) as { agent: { id: string } }).agent.id;

    const mine = await createSession(app, "default");
    const others = await createSession(app, otherAgentId);
    await send(app, mine, "预算在 A 这边", "s-3");
    await send(app, others, "预算在 B 这边", "s-4");

    const hitsA = await hits(app, qs("预算", "&agentId=default"));
    expect(hitsA.length).toBeGreaterThan(0);
    expect(hitsA.every((h) => h.sessionId === mine)).toBe(true);

    const hitsB = await hits(app, qs("预算", `&agentId=${otherAgentId}`));
    expect(hitsB.length).toBeGreaterThan(0);
    expect(hitsB.every((h) => h.sessionId === others)).toBe(true);
    db.close();
  });

  it("limit 钳在 1..50，非法值退回默认 20（NaN 绑成 NULL 会变成不限量）", async () => {
    const { app, messages, db } = makeHost();
    const sessionId = await createSession(app);
    for (let i = 0; i < 60; i += 1) {
      const m = messages.append({ sessionId, role: "user" }).message;
      messages.appendPart({ messageId: m.id, kind: "text", content: `第 ${i} 条预算记录` });
    }

    expect(await hits(app, qs("预算", "&agentId=default"))).toHaveLength(20);
    expect(await hits(app, qs("预算", "&agentId=default&limit=abc"))).toHaveLength(20);
    expect(await hits(app, qs("预算", "&agentId=default&limit=999"))).toHaveLength(50);
    expect(await hits(app, qs("预算", "&agentId=default&limit=0"))).toHaveLength(1);
    db.close();
  });

  it("搜索词为空、全空格、超 200 字，或没带 agentId，都 400", async () => {
    const { app, db } = makeHost();
    const queries = [
      "q=&agentId=default",
      "q=%20%20&agentId=default",
      qs("长".repeat(201), "&agentId=default"),
      qs("预算"),
    ];
    for (const query of queries) {
      const res = await search(app, query);
      expect(res.status, query.slice(0, 40)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION_FAILED");
    }
    db.close();
  });
});

describe("导出对话", () => {
  it("Markdown 含标题、双方消息与工具调用行，坏掉的片段只跳过一行", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-1", "run_command", { command: "echo hibot-export" }),
      textEvents("命令跑完了"),
    ]);
    const { app, messages, db } = makeHost({ provider });
    const sessionId = await createSession(app);
    expect((await rename(app, sessionId, "导出测试")).status).toBe(200);
    await send(app, sessionId, "跑一下 echo hibot-export", "e-1");

    // 塞一条写坏的 tool_call 片段：旧版本格式或写到一半被强杀的片段在真实库里存在
    const assistant = messages.listBySession(sessionId).find((m) => m.role === "assistant");
    if (!assistant) throw new Error("这一轮应该落了一条助手消息");
    messages.appendPart({ messageId: assistant.id, kind: "tool_call", content: "{坏掉的 JSON" });

    const res = await app.request(`/v1/sessions/${sessionId}/export`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const disposition = res.headers.get("content-disposition") ?? "";
    expect(disposition).toContain("attachment");
    expect(disposition).toContain("hibot-chat.md");

    const md = await res.text();
    expect(md.startsWith("# 导出测试\n\n> Bot：HiBot · 导出时间：")).toBe(true);
    expect(md).toContain("**你**：跑一下 echo hibot-export");
    expect(md).toContain("**HiBot**：命令跑完了");
    expect(md).toContain("> 工具调用：run_command — ok");
    // 参数预览是那行引用，压成一行才有得看
    expect(md).toContain('> {"command":"echo hibot-export"}');
    // 坏片段被跳过，既没抛错也没把垃圾写进文件
    expect(md).not.toContain("坏掉的 JSON");
    db.close();
  });

  it("没起过名的会话，标题兜底成「未命名对话」", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    const res = await app.request(`/v1/sessions/${sessionId}/export`, { headers: auth });
    expect(res.status).toBe(200);
    expect((await res.text()).startsWith("# 未命名对话")).toBe(true);
    db.close();
  });

  it("已删或不存在的会话 404", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    expect((await remove(app, sessionId)).status).toBe(200);

    const deleted = await app.request(`/v1/sessions/${sessionId}/export`, { headers: auth });
    expect(deleted.status).toBe(404);
    const ghost = await app.request("/v1/sessions/ghost/export", { headers: auth });
    expect(ghost.status).toBe(404);
    db.close();
  });
});
