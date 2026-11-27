import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createAgentsRepo, createRulesRepo, defaultMigrationsDir, migrate, openDb } from "@hibot/store";
import { RuleScheduler } from "../src/rules.js";
import { createRuleRoutes } from "../src/routes/rules.js";

/**
 * 定时规则接口的最小端到端检查（PRD E7）。
 *
 * 仓储与 cron 各有自己的单测，这里只守一件它们管不到的事：
 * **从 HTTP 进去的那条路是通的**——校验失败要回 400 且说人话，cron 坏了不许落库，
 * 「立即运行」要立刻给 202 + 会话 id。少了这一层，前三者全绿而接口照样可能 500。
 */

const quietLogger = { info: (): void => {}, warn: (): void => {}, error: (): void => {} };

function makeApp() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const rules = createRulesRepo(db);
  const agents = createAgentsRepo(db);
  agents.ensureDefault();
  // 假的一轮：只证明"起得来"，会话内容不在这一层验（那是 runReplies 的事）
  const scheduler = new RuleScheduler({
    rules,
    runRule: () => ({ sessionId: "session-1", finished: Promise.resolve() }),
    logger: quietLogger,
  });
  const app = new Hono();
  app.route("/", createRuleRoutes({ rules, agents, scheduler }));
  return { app, db, rules };
}

const valid = { agentId: "default", name: "早报", prompt: "写一份昨天的工作日报", cron: "0 9 * * *" };

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  // as: 测试里读的是自己刚发出去的形状，不是外部输入
  return (await res.json()) as Record<string, unknown>;
}

describe("定时规则接口", () => {
  it("一条都没有时给空列表（不是 404，也不是 null）", async () => {
    const { app, db } = makeApp();
    const res = await app.request("/v1/rules");
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({ rules: [] });
    db.close();
  });

  it("新建：201 + 规则本身，nextRunAt 立刻能算出来", async () => {
    const { app, db } = makeApp();
    const created = await app.request("/v1/rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(valid),
    });
    expect(created.status).toBe(201);
    const rule = await jsonOf(created);
    expect(rule["name"]).toBe("早报");
    expect(rule["enabled"]).toBe(true);
    expect(rule["failCount"]).toBe(0);

    const list = await jsonOf(await app.request("/v1/rules"));
    const rows = list["rules"] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    const nextRunAt = rows[0]?.["nextRunAt"];
    expect(typeof nextRunAt).toBe("string");
    expect(Number.isFinite(Date.parse(nextRunAt as string))).toBe(true);
    db.close();
  });

  it("cron 看不懂：400 + 中文人话，并且一条都不落库", async () => {
    const { app, db, rules } = makeApp();
    const res = await app.request("/v1/rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...valid, cron: "每天早上九点" }),
    });
    expect(res.status).toBe(400);
    const problem = await jsonOf(res);
    expect(problem["code"]).toBe("VALIDATION_FAILED");
    expect(String(problem["detail"])).toContain("cron");
    expect(rules.list()).toEqual([]);
    db.close();
  });

  it("名字或那句话为空、Bot 不存在：各自给 400 / 404，不是 500", async () => {
    const { app, db } = makeApp();
    const noName = await app.request("/v1/rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...valid, name: "   " }),
    });
    expect(noName.status).toBe(400);

    const noPrompt = await app.request("/v1/rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...valid, prompt: "" }),
    });
    expect(noPrompt.status).toBe(400);

    const noAgent = await app.request("/v1/rules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...valid, agentId: "ghost" }),
    });
    expect(noAgent.status).toBe(404);
    db.close();
  });

  it("改 cron 之后下次时间跟着变（重排的依据）", async () => {
    const { app, db } = makeApp();
    const created = await jsonOf(
      await app.request("/v1/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(valid),
      }),
    );
    const id = String(created["id"]);

    const before = await jsonOf(await app.request("/v1/rules"));
    const beforeAt = String((before["rules"] as Array<Record<string, unknown>>)[0]?.["nextRunAt"]);

    const patched = await app.request(`/v1/rules/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cron: "0 21 * * *" }),
    });
    expect(patched.status).toBe(200);
    expect((await jsonOf(patched))["cron"]).toBe("0 21 * * *");

    const after = await jsonOf(await app.request("/v1/rules"));
    const afterAt = String((after["rules"] as Array<Record<string, unknown>>)[0]?.["nextRunAt"]);
    expect(afterAt).not.toBe(beforeAt);
    db.close();
  });

  it("PATCH 什么都不改、PATCH 不存在的 id：400 / 404", async () => {
    const { app, db } = makeApp();
    const created = await jsonOf(
      await app.request("/v1/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(valid),
      }),
    );
    const id = String(created["id"]);

    const empty = await app.request(`/v1/rules/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(empty.status).toBe(400);

    const missing = await app.request("/v1/rules/ghost", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(missing.status).toBe(404);
    db.close();
  });

  it("立即运行：202 + 会话 id，并且账上的最近一次结果变成 ok", async () => {
    const { app, db, rules } = makeApp();
    const created = await jsonOf(
      await app.request("/v1/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(valid),
      }),
    );
    const id = String(created["id"]);

    const run = await app.request(`/v1/rules/${id}/run`, { method: "POST" });
    expect(run.status).toBe(202);
    expect(await jsonOf(run)).toEqual({ sessionId: "session-1" });

    // 落账在后台的 Promise 上，等它跑完再看库
    await Promise.resolve();
    await Promise.resolve();
    const stored = rules.get(id);
    expect(stored?.lastStatus).toBe("ok");
    expect(stored?.lastSessionId).toBe("session-1");
    db.close();
  });

  it("删除：204，之后再读就没了", async () => {
    const { app, db } = makeApp();
    const created = await jsonOf(
      await app.request("/v1/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(valid),
      }),
    );
    const id = String(created["id"]);

    const removed = await app.request(`/v1/rules/${id}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    expect(await jsonOf(await app.request("/v1/rules"))).toEqual({ rules: [] });
    // 再删一次：404，不是"又成功了一遍"
    expect((await app.request(`/v1/rules/${id}`, { method: "DELETE" })).status).toBe(404);
    db.close();
  });
});
