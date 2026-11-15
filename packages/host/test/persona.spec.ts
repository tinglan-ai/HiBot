import { describe, expect, it } from "vitest";
import { auth, makeHost } from "./helpers.js";

interface AgentDto {
  id: string;
  name: string;
  persona: string;
  tier: string;
  updatedAt: number;
}

interface VersionDto {
  id: number;
  agentId: string;
  persona: string;
  createdAt: number;
}

type Host = ReturnType<typeof makeHost>;

async function createBot(host: Host, body: Record<string, unknown>): Promise<AgentDto> {
  const res = await host.app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify(body),
  });
  return ((await res.json()) as { agent: AgentDto }).agent;
}

async function versions(host: Host, agentId: string): Promise<VersionDto[]> {
  const res = await host.app.request(`/v1/agents/${agentId}/persona/versions`, { headers: auth });
  return ((await res.json()) as { versions: VersionDto[] }).versions;
}

async function patch(host: Host, agentId: string, body: Record<string, unknown>): Promise<AgentDto> {
  const res = await host.app.request(`/v1/agents/${agentId}`, {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify(body),
  });
  return ((await res.json()) as { agent: AgentDto }).agent;
}

const rollback = async (
  host: Host,
  agentId: string,
  versionId: number,
  expectedUpdatedAt?: number,
): Promise<Response> =>
  await host.app.request(`/v1/agents/${agentId}/persona/rollback`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ versionId, ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }) }),
  });

describe("人格版本", () => {
  it("创建时就有第一版，保存人格会增加一版", async () => {
    const host = makeHost();
    const bot = await createBot(host, { name: "小周", persona: "说话直接" });

    const first = await versions(host, bot.id);
    expect(first).toHaveLength(1);
    expect(first[0]?.persona).toBe("说话直接");

    const updated = await patch(host, bot.id, { persona: "说话直接，先给结论" });
    expect(updated.persona).toContain("先给结论");

    const list = await versions(host, bot.id);
    expect(list).toHaveLength(2);
    // 倒序：最新的在最前
    expect(list[0]?.persona).toContain("先给结论");
    host.db.close();
  });

  it("只改名字不进人格历史：那会让历史被无关变更冲掉", async () => {
    const host = makeHost();
    const bot = await createBot(host, { name: "小周", persona: "A" });

    await patch(host, bot.id, { name: "老周" });
    await patch(host, bot.id, { emoji: "🔧" });
    await patch(host, bot.id, { tier: "readonly" });

    expect(await versions(host, bot.id)).toHaveLength(1);
    host.db.close();
  });

  it("回滚把人格改回去，且不新增一条重复版本", async () => {
    const host = makeHost();
    const bot = await createBot(host, { name: "小周", persona: "第一版" });
    await patch(host, bot.id, { persona: "第二版" });

    const list = await versions(host, bot.id);
    const oldest = list.at(-1);
    expect(oldest?.persona).toBe("第一版");

    const res = await rollback(host, bot.id, oldest?.id ?? 0);
    expect(res.status).toBe(200);
    const rolled = ((await res.json()) as { agent: AgentDto }).agent;
    expect(rolled.persona).toBe("第一版");

    // 回滚只重新选中一版，历史条目数不变
    expect(await versions(host, bot.id)).toHaveLength(2);
    host.db.close();
  });

  it("带 expectedUpdatedAt 的回滚是 CAS：过期请求 409，不会覆盖别人刚保存的人格", async () => {
    const host = makeHost();
    const bot = await createBot(host, { name: "小周", persona: "第一版" });
    const latest = await patch(host, bot.id, { persona: "第二版" });

    const versionList = await versions(host, bot.id);
    const oldest = versionList.at(-1);

    const stale = await rollback(host, bot.id, oldest?.id ?? 0, latest.updatedAt - 1);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { detail: string }).detail).toContain("这个 Bot 刚在别处改过");

    // 过期请求不能把"第二版"回滚掉
    const res = await host.app.request("/v1/agents", { headers: auth });
    const list = ((await res.json()) as { agents: AgentDto[] }).agents;
    expect(list.find((a) => a.id === bot.id)?.persona).toBe("第二版");

    const ok = await rollback(host, bot.id, oldest?.id ?? 0, latest.updatedAt);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { agent: AgentDto }).agent.persona).toBe("第一版");
    host.db.close();
  });

  it("不能拿别的 Bot 的版本回滚（跨 Bot 覆盖人格）", async () => {
    const host = makeHost();
    const a = await createBot(host, { name: "甲", persona: "甲的设定" });
    const b = await createBot(host, { name: "乙", persona: "乙的设定" });

    const aVersion = (await versions(host, a.id))[0];
    const res = await rollback(host, b.id, aVersion?.id ?? 0);
    expect(res.status).toBe(404);

    // 乙的人格没被动过
    const check = await host.app.request("/v1/agents", { headers: auth });
    const list = ((await check.json()) as { agents: AgentDto[] }).agents;
    expect(list.find((item) => item.id === b.id)?.persona).toBe("乙的设定");
    host.db.close();
  });

  it("回滚到不存在的版本返回 404，参数缺失 400", async () => {
    const host = makeHost();
    const bot = await createBot(host, { name: "小周" });

    expect((await rollback(host, bot.id, 999_999)).status).toBe(404);
    const bad = await host.app.request(`/v1/agents/${bot.id}/persona/rollback`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });
    expect(bad.status).toBe(400);
    host.db.close();
  });
});
