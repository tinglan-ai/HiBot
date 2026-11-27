import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startHost } from "../src/index.js";
import { scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";

/**
 * 后台回合的审批等待上限（批次 A4）。
 *
 * 交互对话 1 小时够用，因为人就在电脑前；而定时规则半夜跑起来的那一轮，
 * 审批要到第二天早上才有人看——1 小时等于让它白跑一遍。
 *
 * 为什么用真宿主（startHost）而不是 buildApp 的轻装版本：规则回合是由调度器
 * 从 createScheduledTurn 起的，那条链路只有走真实装配才接得上；这也正是
 * "接线漏了"最容易发生的地方。
 */
describe("后台回合的审批 TTL", () => {
  it("定时规则发起的审批等 12 小时，并带着后台标记", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-approval-ttl-"));
    const provider = scriptedProvider([
      toolCallEvents("call-rule", "delete_path", { path: "build", recursive: true }),
      textEvents("好，不删了"),
    ]);
    const host = await startHost({ dataDir: dir, inMemoryDb: true, port: 0, provider });
    const headers = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
    try {
      const created = await fetch(`${host.origin}/v1/rules`, {
        method: "POST",
        headers,
        body: JSON.stringify({ agentId: "default", name: "夜间清理", prompt: "清理构建产物", cron: "0 3 * * *" }),
      });
      expect(created.status).toBe(201);
      const rule = (await created.json()) as { id: string };

      const ran = await fetch(`${host.origin}/v1/rules/${rule.id}/run`, { method: "POST", headers });
      expect(ran.status).toBe(202);

      interface ApprovalRowDto {
        id: string;
        createdAt: number;
        expiresAt: number;
        background?: boolean;
      }
      // 规则回合是异步起的，没有可以直接 await 的 promise：轮询待办直到卡片出现
      let row: ApprovalRowDto | undefined;
      for (let i = 0; i < 100 && row === undefined; i += 1) {
        const body = (await (await fetch(`${host.origin}/v1/approvals`, { headers })).json()) as {
          approvals: ApprovalRowDto[];
        };
        row = body.approvals[0];
        if (row === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(row, "规则回合应该弹出一张审批卡").toBeDefined();
      expect(row?.background, "规则回合是后台回合：界面靠它说「今晚不处理它会失效」").toBe(true);
      expect(
        (row?.expiresAt ?? 0) - (row?.createdAt ?? 0),
        "后台审批等 12 小时，不能还是 1 小时",
      ).toBe(12 * 60 * 60 * 1000);

      // 收尾：拒绝它，别让这一轮在测试进程里真的挂着等 12 小时
      const decided = await fetch(`${host.origin}/v1/approvals/${row?.id ?? ""}/decide`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "deny" }),
      });
      expect(decided.status).toBe(200);
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
