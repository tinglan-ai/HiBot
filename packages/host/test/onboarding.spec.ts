import { describe, expect, it } from "vitest";
import { auth, makeHost } from "./helpers.js";

/**
 * 首屏与启动向导要用的两个信号（HIB-052/053）。
 *
 * 这两条都是"界面靠宿主说实话"的地方：
 * - injected：注入的模型本来就能聊，不该把用户往配置向导里推；
 * - agentsFailures：把"拉列表失败"变成可复现的，才验得了左栏的重试入口。
 */
describe("GET /v1/settings/model 的 injected 标记", () => {
  it("注入 provider 时标 injected=true，用户没配网关也能聊", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/settings/model", { headers: auth });
    const body = (await res.json()) as { configured: boolean; injected?: boolean };
    expect(body.injected).toBe(true);
    // 没配网关，但注入的 provider 在，所以"能不能聊"与"配没配"是两件事
    expect(body.configured).toBe(false);
    db.close();
  });

  it("没注入 provider 时 injected=false：这时没配就是真的没配", async () => {
    const { app, db } = makeHost({ provider: null });
    const res = await app.request("/v1/settings/model", { headers: auth });
    const body = (await res.json()) as { injected?: boolean };
    expect(body.injected).toBe(false);
    db.close();
  });
});

describe("GET /v1/agents 的失败注入（仅测试）", () => {
  it("前 N 次返回 500，之后正常返回——重试才有东西可重试", async () => {
    const { app, db } = makeHost({ agentsFailures: 1 });

    const first = await app.request("/v1/agents", { headers: auth });
    expect(first.status).toBe(500);
    const problem = (await first.json()) as { code: string; detail: string };
    expect(problem.code).toBe("INTERNAL");
    // 错误原因要是人话：界面上它会原样出现在错误态里
    expect(problem.detail).toContain("读不到");

    const second = await app.request("/v1/agents", { headers: auth });
    expect(second.status).toBe(200);
    const body = (await second.json()) as { agents: Array<{ id: string }> };
    expect(body.agents.some((a) => a.id === "default")).toBe(true);
    db.close();
  });

  it("不传 agentsFailures 时永远正常（生产路径不变）", async () => {
    const { app, db } = makeHost();
    for (let i = 0; i < 3; i += 1) {
      expect((await app.request("/v1/agents", { headers: auth })).status).toBe(200);
    }
    db.close();
  });
});
