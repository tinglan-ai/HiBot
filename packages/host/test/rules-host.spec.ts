import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startHost } from "../src/index.js";

/**
 * 定时规则的**接线**检查（PRD E7）。
 *
 * 与 rules-api.spec.ts 的区别：那个测路由工厂本身，这个测"宿主的启动路径真的把它接上了"——
 * 规则仓储由 startHost 建、路由由 buildApp 挂、调度器随启动起来。
 * 少了这一层，三个零件各自全绿，而真实宿主里访问 /v1/rules 是 404（这类漏接已经发生过）。
 */
describe("真实宿主里的定时规则", () => {
  it("起一个真宿主：路由挂得上、规则能建能读、下次时间算得出来", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-rules-"));
    const host = await startHost({ dataDir: dir, inMemoryDb: true, port: 0 });
    try {
      const auth = { authorization: `Bearer ${host.token}` };
      const empty = await fetch(`${host.origin}/v1/rules`, { headers: auth });
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({ rules: [] });

      const created = await fetch(`${host.origin}/v1/rules`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ agentId: "default", name: "早报", prompt: "写日报", cron: "0 9 * * *" }),
      });
      expect(created.status).toBe(201);

      const list = (await (await fetch(`${host.origin}/v1/rules`, { headers: auth })).json()) as {
        rules: Array<{ name: string; nextRunAt: string | null }>;
      };
      expect(list.rules).toHaveLength(1);
      expect(list.rules[0]?.name).toBe("早报");
      // 调度器起来了才有"下次运行"：调度器没被 start 时这个字段会是 null
      expect(Number.isFinite(Date.parse(list.rules[0]?.nextRunAt ?? ""))).toBe(true);
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
