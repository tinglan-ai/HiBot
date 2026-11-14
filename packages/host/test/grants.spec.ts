import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents, waitForEvent } from "./helpers.js";

const approvalIdOf = (text: string): string => {
  const m = /"approvalId":"([^"]+)"/.exec(text);
  if (!m?.[1]) throw new Error(`没找到 approvalId：${text.slice(-400)}`);
  return m[1];
};

interface GrantDto {
  fingerprint: string;
  toolName: string;
  grantScope: string;
  description: string;
  argsPreview: string;
}

describe("审批中心（全局待审批）", () => {
  it("别的会话里的待审批也能被看见——切走了就不该看不见", async () => {
    const provider = scriptedProvider([
      toolCallEvents("c-1", "run_command", { command: "rm -rf build" }),
      textEvents("好"),
    ]);
    const { app, bus, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(app);
    const pending = app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删一下", clientMessageId: "g-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: approval.requested"));

    // 不带 sessionId：全局视角
    const all = await app.request("/v1/approvals", { headers: auth });
    const global = (await all.json()) as { approvals: Array<{ id: string; sessionId: string }> };
    expect(global.approvals).toHaveLength(1);
    expect(global.approvals[0]?.sessionId).toBe(sessionId);

    // 带 sessionId：只看这个会话
    const scoped = await app.request(`/v1/approvals?sessionId=${sessionId}`, { headers: auth });
    expect(((await scoped.json()) as { approvals: unknown[] }).approvals).toHaveLength(1);

    // 收拾：拒绝掉，让回合结束
    await app.request(`/v1/approvals/${approvalIdOf(events.join(""))}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    await pending;
    db.close();
  });
});

describe("已记住的授权", () => {
  it("批准并记住之后能列出来，撤销之后同一调用会重新问", async () => {
    const provider = scriptedProvider([
      toolCallEvents("c-a", "run_command", { command: "git push --force origin main" }),
      textEvents("推了"),
      toolCallEvents("c-b", "run_command", { command: "git push --force origin main" }),
      textEvents("又问了一次"),
    ]);
    const { app, bus, db } = makeHost({ provider });
    const events: string[] = [];
    bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(app);

    const send = async (id: string): Promise<Response> =>
      await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "推一下", clientMessageId: id }),
      });

    // 第一轮：批准并记住
    const first = send("g-1");
    await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const firstId = approvalIdOf(events.join(""));
    await app.request(`/v1/approvals/${firstId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "always" }),
    });
    await first;

    // 列表里能看到，且带着人类可读的描述
    const listed = await app.request("/v1/grants", { headers: auth });
    const { grants } = (await listed.json()) as { grants: GrantDto[] };
    expect(grants).toHaveLength(1);
    expect(grants[0]?.toolName).toBe("run_command");
    expect(grants[0]?.grantScope).toBe("command_text");
    expect(grants[0]?.description).toContain("git push");
    expect(grants[0]?.argsPreview).toContain("origin main");

    // 撤销
    const revoked = await app.request(`/v1/grants/${grants[0]?.fingerprint ?? ""}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(((await revoked.json()) as { revoked: boolean }).revoked).toBe(true);

    const afterRevoke = await app.request("/v1/grants", { headers: auth });
    expect(((await afterRevoke.json()) as { grants: unknown[] }).grants).toHaveLength(0);

    // 再发一次同样的命令：必须重新问，而不是拿缓存放行
    const askedBefore = (events.join("").match(/event: approval\.requested/g) ?? []).length;
    const second = send("g-2");
    await waitForEvent(events, (s) => (s.match(/event: approval\.requested/g) ?? []).length > askedBefore);
    const secondId = [...events.join("").matchAll(/"approvalId":"([^"]+)"/g)].at(-1)?.[1] ?? "";
    expect(secondId).not.toBe("");
    await app.request(`/v1/approvals/${secondId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    await second;
    db.close();
  });

  it("撤销不存在的指纹返回 false，不报错", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/grants/no-such-fingerprint", { method: "DELETE", headers: auth });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { revoked: boolean }).revoked).toBe(false);
    db.close();
  });
});
