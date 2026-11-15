import { resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost } from "./helpers.js";

interface ApprovalDto {
  id: string;
  sessionId: string;
  toolName: string;
  description: string;
  reason: string;
  argsPreview: string;
  status: string;
  targetPath: string | null;
  impact: string;
  highRisk: boolean;
  resumeError?: string | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  agentName?: string | null;
}

async function history(app: ReturnType<typeof makeHost>["app"], limit?: number): Promise<ApprovalDto[]> {
  const query = limit === undefined ? "" : `?limit=${limit}`;
  const res = await app.request(`/v1/approvals/history${query}`, { headers: auth });
  return ((await res.json()) as { approvals: ApprovalDto[] }).approvals;
}

const baseInput = {
  toolName: "delete_path",
  description: "delete_path：keep.txt",
  reason: "删除是不可逆的",
  argsPreview: '{"path":"keep.txt"}',
  argsRaw: '{"path":"keep.txt"}',
  fingerprint: "fp-demo",
  grantScope: null,
  ttlMs: 60_000,
};

describe("已处理审批", () => {
  it("拒绝过的操作留在历史里，且不把完整参数交给渲染器", async () => {
    const { app, approvals, db, workspaceRoot } = makeHost();
    const sessionId = await createSession(app);
    const created = approvals.create({
      ...baseInput,
      sessionId,
      // 完整参数里故意放一个像密钥的东西：它不该出现在任何响应里
      argsRaw: '{"path":"keep.txt","token":"sk-live-123"}',
    });
    approvals.decide(created.id, "deny");

    const res = await app.request("/v1/approvals/history", { headers: auth });
    const text = await res.text();
    const list = (JSON.parse(text) as { approvals: ApprovalDto[] }).approvals;

    expect(list).toHaveLength(1);
    const item = list[0];
    expect(item?.status).toBe("denied");
    expect(item?.description).toContain("keep.txt");
    expect(item?.decidedAt).toBeGreaterThan(0);
    expect(item?.agentName).toBe("HiBot");
    expect(item?.targetPath).toBe(resolvePath(workspaceRoot, "keep.txt"));
    expect(item?.impact).toBe("将删除该路径及其全部内容，无法撤销");
    expect(item?.highRisk).toBe(true);
    // 白名单：argsRaw / fingerprint 不是界面需要的，绝不能跟着出去
    expect(text).not.toContain("sk-live-123");
    expect(text).not.toContain("argsRaw");
    expect(text).not.toContain("fp-demo");
    db.close();
  });

  it("待办也带影响面与绝对路径，且不泄漏完整参数里的假密钥", async () => {
    const { app, approvals, db, workspaceRoot } = makeHost();
    const sessionId = await createSession(app);
    approvals.create({
      ...baseInput,
      sessionId,
      toolName: "run_command",
      argsPreview: '{"command":"rm -rf build","cwd":"sub"}',
      // 假密钥放在 argsRaw 里：影响面只该带路径与一句后果
      argsRaw: '{"command":"rm -rf build","cwd":"sub","apiKey":"sk-live-pending"}',
    });

    const res = await app.request("/v1/approvals", { headers: auth });
    const text = await res.text();
    const list = (JSON.parse(text) as { approvals: ApprovalDto[] }).approvals;
    const item = list[0];
    expect(item?.targetPath).toBe(resolvePath(workspaceRoot, "sub"));
    expect(item?.impact).toContain("执行命令");
    expect(item?.highRisk).toBe(true);
    expect(text).not.toContain("sk-live-pending");
    expect(text).not.toContain("argsRaw");
    db.close();
  });

  it("续跑失败原因写进库，历史接口带 resumeError", async () => {
    const { app, approvals, db } = makeHost();
    const sessionId = await createSession(app);
    const created = approvals.create({ ...baseInput, sessionId });
    approvals.decide(created.id, "once");
    approvals.setResumeError(created.id, "操作已批准但没能执行：网关没了");

    const list = await history(app);
    expect(list[0]?.status).toBe("approved_once");
    expect(list[0]?.resumeError).toContain("网关没了");
    db.close();
  });

  it("待决的不进历史；过期的会进历史，而不是凭空消失", async () => {
    const { app, approvals, db } = makeHost();
    const sessionId = await createSession(app);
    approvals.create({ ...baseInput, sessionId });
    // ttl 为负 = 创建时就已经过期。启动/查询时会转成 expired
    approvals.create({ ...baseInput, sessionId, fingerprint: "fp-old", ttlMs: -1 });

    // 过期清理由待办查询负责：打开历史不该顺手改变待办状态。
    // 造了两条：一条正常待决（仍在待办里），一条 ttl 为负（必须转成 expired）
    const pending = await app.request("/v1/approvals", { headers: auth });
    expect(((await pending.json()) as { approvals: unknown[] }).approvals).toHaveLength(1);

    const list = await history(app);
    expect(list.map((a) => a.status)).toEqual(["expired"]);
    db.close();
  });

  it("历史按决定时间倒序，limit 生效", async () => {
    const { app, approvals, db } = makeHost();
    const sessionId = await createSession(app);
    const ids: string[] = [];
    for (const decision of ["once", "deny", "always"] as const) {
      const created = approvals.create({ ...baseInput, sessionId, fingerprint: `fp-${decision}` });
      approvals.decide(created.id, decision);
      ids.push(created.id);
      // 保证 decided_at 有先后，排序断言才有意义
      await new Promise((resolve) => setTimeout(resolve, 3));
    }

    const all = await history(app);
    expect(all.map((a) => a.id)).toEqual(ids.toReversed());

    const limited = await history(app, 2);
    expect(limited).toHaveLength(2);
    expect(limited.map((a) => a.id)).toEqual([ids[2], ids[1]]);
    db.close();
  });

  it("历史里能标出是哪个 Bot 想做的", async () => {
    const { app, approvals, db } = makeHost();
    const created = await app.request("/v1/agents", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "小周" }),
    });
    const agentId = ((await created.json()) as { agent: { id: string } }).agent.id;
    const sessionId = await createSession(app, agentId);

    const approval = approvals.create({ ...baseInput, sessionId });
    approvals.decide(approval.id, "deny");

    const list = await history(app);
    expect(list[0]?.agentName).toBe("小周");
    db.close();
  });
});
