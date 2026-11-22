import { describe, expect, it } from "vitest";
import { EXPORT_FORMAT_VERSION, type ExportBundle } from "@hibot/protocol";
import { auth, makeHost } from "./helpers.js";

/**
 * 群回复策略与委派元数据随导出包走（这一轮的账）。
 *
 * 上一轮给 sessions 加了 reply_policy、给 messages 加了 delegated_by_agent_id /
 * delegation_reason，但导出包没带：用户换台机器导入后，群里每句话都会唤醒所有人，
 * 被委派出来的回复也看不出是交接来的。这里守"新包带得走、旧包进得来、坏包回滚干净"。
 */

const meta = {
  formatVersion: EXPORT_FORMAT_VERSION,
  scope: "full" as const,
  exportedAt: 1,
  appVersion: "0.1.0",
  counts: {},
};

describe("导出：策略与委派都在包里", () => {
  it("会话带 replyPolicy；委派消息给 Bot 名字，查不到作者就给 null", async () => {
    const host = makeHost();
    const colleague = host.agents.create({ name: "小周", persona: "你是后端。" });
    const group = host.sessions.create({
      agentId: "default",
      title: "协作群",
      participantIds: [colleague.id],
    });
    host.sessions.setReplyPolicy(group.id, "primary");
    host.messages.append({
      sessionId: group.id,
      role: "assistant",
      authorAgentId: colleague.id,
      delegatedByAgentId: "default",
      delegationReason: "@小周 帮我审一下",
    });
    // 委派者被硬删（库里连行都没有）：只丢委派信息，消息本身必须还在
    host.messages.append({
      sessionId: group.id,
      role: "assistant",
      authorAgentId: colleague.id,
      delegatedByAgentId: "bot-ghost",
      delegationReason: "早已不在的同事",
    });

    const res = await host.app.request("/v1/export?scope=full", { headers: auth });
    expect(res.status).toBe(200);
    const bundle = (await res.json()) as ExportBundle;

    expect(bundle.sessions?.[0]?.replyPolicy).toBe("primary");
    expect(bundle.messages?.[0]?.delegation).toEqual({
      byBotName: "HiBot",
      reason: "@小周 帮我审一下",
    });
    expect(bundle.messages?.[1]?.delegation).toBeNull();
    // 包里不该出现本机的 Bot id：换台机器它就没有意义
    const json = JSON.stringify(bundle.messages);
    expect(json).not.toContain("bot-ghost");
  });
});

describe("导入：旧包兼容、新包保留、坏包回滚", () => {
  it("旧包没有这两个字段：策略按 all、消息没有委派，不报错", async () => {
    const host = makeHost();
    const oldBundle = {
      meta,
      providers: [],
      bots: [],
      ui: null,
      sessions: [
        { id: "s-old-meta", botName: "HiBot", title: "旧对话", createdAt: 1, updatedAt: 1, participants: ["HiBot"] },
      ],
      messages: [
        {
          id: "m-old-meta",
          sessionId: "s-old-meta",
          role: "user",
          seq: 1,
          authorBotName: null,
          createdAt: 2,
          completedAt: null,
          parts: [{ kind: "text", ordinal: 1, content: "以前的消息", createdAt: 2 }],
        },
      ],
    };

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(oldBundle),
    });
    expect(res.status).toBe(200);
    expect(host.sessions.get("s-old-meta")?.replyPolicy).toBe("all");
    const [message] = host.messages.listBySession("s-old-meta");
    expect(message?.delegatedByAgentId).toBeNull();
    expect(message?.delegationReason).toBeNull();
  });

  it("新包：导出再导入，策略与委派都还在", async () => {
    // 真正走一遍导出 → 导入，而不是手搓一个"新包"：字段在 parse/toImportInput
    // 任何一层被丢掉，这里都会露出来
    const source = makeHost();
    const colleague = source.agents.create({ name: "小周", persona: "你是后端。" });
    const group = source.sessions.create({
      agentId: "default",
      title: "协作群",
      participantIds: [colleague.id],
    });
    source.sessions.setReplyPolicy(group.id, "primary");
    source.messages.append({
      sessionId: group.id,
      role: "assistant",
      authorAgentId: colleague.id,
      delegatedByAgentId: "default",
      delegationReason: "@小周 帮我审一下",
    });
    const exported = await (await source.app.request("/v1/export?scope=full", { headers: auth })).text();

    const target = makeHost();
    const res = await target.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: exported,
    });
    expect(res.status).toBe(200);

    expect(target.sessions.get(group.id)?.replyPolicy).toBe("primary");
    const colleagueId = target.agents.list().find((agent) => agent.name === "小周")?.id;
    const [message] = target.messages.listBySession(group.id);
    expect(message?.authorAgentId).toBe(colleagueId);
    expect(message?.delegatedByAgentId).toBe("default");
    expect(message?.delegationReason).toBe("@小周 帮我审一下");
  });

  it("委派者名字在本机找不到：消息照进，委派信息为 null", () => {
    const host = makeHost();
    host.transfer.importBundle({
      bots: [],
      sessions: [
        {
          id: "s-lost-author",
          botName: "HiBot",
          title: "历史对话",
          replyPolicy: "all",
          createdAt: 1,
          updatedAt: 1,
          participants: ["HiBot"],
        },
      ],
      messages: [
        {
          id: "m-lost-author",
          sessionId: "s-lost-author",
          role: "assistant",
          seq: 1,
          authorBotName: null,
          createdAt: 1,
          completedAt: null,
          parts: [],
          delegation: { byBotName: "早已删除的同事", reason: "当年的一句交办" },
        },
      ],
    });

    const [message] = host.messages.listBySession("s-lost-author");
    expect(message).toBeDefined();
    expect(message?.delegatedByAgentId).toBeNull();
    expect(message?.delegationReason).toBeNull();
  });

  it("坏包写到一半失败：带 replyPolicy 的会话与消息一起回滚", async () => {
    const host = makeHost();
    const sessionsBefore = host.sessions.list().length;
    const broken = {
      meta,
      providers: [],
      bots: [],
      ui: null,
      sessions: [
        {
          id: "s-broken-meta",
          botName: "HiBot",
          title: "坏包",
          replyPolicy: "primary",
          createdAt: 1,
          updatedAt: 1,
          participants: ["HiBot"],
        },
      ],
      messages: [
        { id: "b1", sessionId: "s-broken-meta", role: "user", seq: 1, authorBotName: null, createdAt: 1, completedAt: null, parts: [] },
        { id: "b2", sessionId: "s-broken-meta", role: "user", seq: 1, authorBotName: null, createdAt: 1, completedAt: null, parts: [] },
      ],
    };

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(broken),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { detail: string }).detail).toContain("回滚");
    expect(host.sessions.list()).toHaveLength(sessionsBefore);
    expect(host.sessions.get("s-broken-meta")).toBeNull();
    expect(host.messages.listBySession("s-broken-meta")).toEqual([]);
  });
});
