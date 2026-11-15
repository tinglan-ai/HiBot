import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents, waitForEvent } from "./helpers.js";

/**
 * 审批挂起与恢复（HIB-064）。
 *
 * 这些用例都在模拟"宿主进程被杀掉、用户重启应用"：第一个 app 的回合停在
 * awaitApproval 上（跟真实进程一样，那个 Promise 再也不会有人唤醒），
 * 第二个 app 读同一份库启动。区分真假续跑只有一个标准——
 * 批准之后工具真的执行了，拒绝之后它真的没执行。
 */

const approvalIdOf = (text: string): string => {
  const m = /"approvalId":"([^"]+)"/.exec(text);
  if (!m?.[1]) throw new Error(`没找到 approvalId：${text.slice(-500)}`);
  return m[1];
};

/** 造一个"已经存在、删掉就能看出来"的文件 */
function makeVictim(): { workspaceRoot: string; target: string } {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "hibot-resume-"));
  const target = join(workspaceRoot, "待删.txt");
  writeFileSync(target, "这段内容必须活到用户点头为止", "utf8");
  return { workspaceRoot, target };
}

/** 轮询到条件成立；续跑是"决定接口返回之后才跑"，没有 Promise 可等 */
async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待超时：${what}`);
}

describe("审批挂起与恢复", () => {
  it("重启后批准：从断点续跑，文件真的被删掉", async () => {
    const { workspaceRoot, target } = makeVictim();
    const provider = scriptedProvider([
      toolCallEvents("call-r1", "delete_path", { path: target }),
      textEvents("删好了"),
    ]);
    const first = makeHost({ provider, workspaceRoot });
    const events: string[] = [];
    first.bus.subscribe({ write: (c) => events.push(c), close: () => {} });

    const sessionId = await createSession(first.app);
    // 不 await：这个回合会一直停在等审批，和真实进程被杀之前一样
    const hung = Promise.resolve(first.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "把这个文件删了", clientMessageId: "r-1" }),
    }));
    void hung.catch(() => {});

    const asked = await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    const approvalId = approvalIdOf(asked);
    expect(first.journal.getByApproval(approvalId), "断点必须在 await 之前就落库").toBeDefined();
    expect(existsSync(target)).toBe(true);

    // ---- 进程重启 ----
    expect(first.approvals.reclaimPending()).toEqual({ suspended: 1, expired: 0 });
    const second = makeHost({
      db: first.db,
      workspaceRoot,
      provider: scriptedProvider([textEvents("删好了")]),
    });

    const list = await second.app.request("/v1/approvals", { headers: auth });
    const pending = (await list.json()) as { approvals: Array<{ id: string; status: string }> };
    expect(pending.approvals.find((a) => a.id === approvalId)?.status, "挂起也是需要你").toBe("suspended");

    const decided = await second.app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(200);
    expect(((await decided.json()) as { resumed?: boolean }).resumed).toBe(true);

    await until(() => !existsSync(target), "文件被删掉");
    // 只执行一次：续跑复用了断点里那次调用，没有重放
    expect(second.audit.listBySession(sessionId).filter((r) => r.toolName === "delete_path")).toHaveLength(1);

    // 回合收尾了，而不是挂着一条永远"正在输入"的消息
    await until(
      () => second.messages.listBySession(sessionId).some((m) => m.role === "assistant" && m.parts.some((p) => p.kind === "text" && p.content.includes("删好了"))),
      "续跑把回复写完",
    );
    expect(second.journal.getByApproval(approvalId), "断点被这一趟消费掉").toBeUndefined();
    second.db.close();
  });

  it("重启后拒绝：文件原地不动，回合照样收尾（模型收到拒绝）", async () => {
    const { workspaceRoot, target } = makeVictim();
    const provider = scriptedProvider([
      toolCallEvents("call-r2", "delete_path", { path: target }),
      textEvents("那我不动了"),
    ]);
    const first = makeHost({ provider, workspaceRoot });
    const events: string[] = [];
    first.bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(first.app);
    const hung = Promise.resolve(first.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删了这个文件", clientMessageId: "r-2" }),
    }));
    void hung.catch(() => {});
    const approvalId = approvalIdOf(await waitForEvent(events, (s) => s.includes("event: approval.requested")));

    first.approvals.reclaimPending();
    const second = makeHost({
      db: first.db,
      workspaceRoot,
      provider: scriptedProvider([textEvents("那我不动了")]),
    });
    const decided = await second.app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decided.status).toBe(200);

    await until(
      () => second.messages.listBySession(sessionId).some((m) => m.role === "assistant" && m.parts.some((p) => p.kind === "text" && p.content.includes("那我不动了"))),
      "拒绝后回合也要收尾",
    );
    expect(existsSync(target), "拒绝就是真的没执行").toBe(true);
    expect(second.approvals.get(approvalId)?.status).toBe("denied");
    second.db.close();
  });

  it("断点接不上时明确报错，不假装成功", async () => {
    const { workspaceRoot, target } = makeVictim();
    const provider = scriptedProvider([
      toolCallEvents("call-r3", "delete_path", { path: target }),
      textEvents("删好了"),
    ]);
    const first = makeHost({ provider, workspaceRoot });
    const events: string[] = [];
    first.bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(first.app);
    const hung = Promise.resolve(first.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "删了这个文件", clientMessageId: "r-3" }),
    }));
    void hung.catch(() => {});
    const approvalId = approvalIdOf(await waitForEvent(events, (s) => s.includes("event: approval.requested")));
    first.approvals.reclaimPending();

    // 重启后的进程没配网关：断点还在，但这一趟根本发不出模型请求
    const second = makeHost({ db: first.db, workspaceRoot, provider: null });
    const decided = await second.app.request(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    expect(decided.status).toBe(409);
    const body = (await decided.json()) as { code: string };
    expect(body.code).toBe("TASK_NOT_RESUMABLE");
    // 没有偷偷执行
    expect(existsSync(target)).toBe(true);
    second.db.close();
  });
});