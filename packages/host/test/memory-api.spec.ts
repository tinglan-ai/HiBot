import { describe, expect, it } from "vitest";
import { auth, makeHost } from "./helpers.js";

/**
 * 记忆接口（《10-架构/03》§5）。
 *
 * 一条最要紧的断言在最后：**没有令牌读不到**。记忆文件里是用户的私人事实
 * （客户名字、项目约定、他纠正过你什么），而宿主只监听 127.0.0.1 不算防护——
 * 同机任何程序都能读走。这个坑在群聊摘要那里已经吃过一次。
 */

interface MemoryDto {
  agentId: string;
  path: string;
  markdown: string;
  entries: Array<{ content: string; category: string; pinned: boolean }>;
  historyCount: number;
}

async function getMemory(app: ReturnType<typeof makeHost>["app"], id: string): Promise<MemoryDto> {
  const res = await app.request(`/v1/agents/${id}/memory`, { headers: auth });
  expect(res.status).toBe(200);
  return (await res.json()) as MemoryDto;
}

describe("记忆接口", () => {
  it("新 Bot 没有记忆时返回空内容而不是 404", async () => {
    const host = makeHost();
    const memory = await getMemory(host.app, "default");
    expect(memory.agentId).toBe("default");
    expect(memory.entries).toEqual([]);
    expect(memory.markdown).toBe("");
    // 路径要给出来：用户得知道记忆存在哪个文件
    expect(memory.path).toContain("default.md");
  });

  it("保存整份文件后能读回来，条目被解析出来", async () => {
    const host = makeHost();
    const body = "# 我的记忆\n\n- 用户叫小周 <!-- 2026-11-23T00:00:00.000Z | fact | pinned -->\n";
    const saved = await host.app.request("/v1/agents/default/memory", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ markdown: body }),
    });
    expect(saved.status).toBe(200);
    const dto = (await saved.json()) as MemoryDto;
    expect(dto.entries).toHaveLength(1);
    expect(dto.entries[0]?.content).toBe("用户叫小周");
    expect(dto.entries[0]?.pinned).toBe(true);
    expect(dto.entries[0]?.category).toBe("fact");
    expect((await getMemory(host.app, "default")).markdown).toBe(body);
  });

  it("保存时会留快照，versions 能列出、restore 能回滚", async () => {
    const host = makeHost();
    const save = (markdown: string) =>
      host.app.request("/v1/agents/default/memory", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ markdown }),
      });
    await save("- 第一版\n");
    await save("- 第二版\n");
    expect((await getMemory(host.app, "default")).historyCount).toBeGreaterThanOrEqual(1);

    const versionsRes = await host.app.request("/v1/agents/default/memory/versions", { headers: auth });
    expect(versionsRes.status).toBe(200);
    const { versions } = (await versionsRes.json()) as { versions: Array<{ stamp: string }> };
    expect(versions.length).toBeGreaterThanOrEqual(1);

    const restore = await host.app.request("/v1/agents/default/memory/restore", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ stamp: versions[0]?.stamp }),
    });
    expect(restore.status).toBe(200);
    expect(((await restore.json()) as MemoryDto).markdown).toBe("- 第一版\n");
  });

  it("回滚到不存在的版本回 404 并说人话（快照被轮转掉是用户能理解的事）", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/agents/default/memory/restore", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ stamp: "1999-01-01T00-00-00-000Z" }),
    });
    expect(res.status).toBe(404);
    const problem = (await res.json()) as { detail?: string };
    expect(problem.detail ?? "").toContain("快照");
  });

  it("给一个不存在的 Bot 建记忆直接 404：不留下孤儿文件", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/agents/nobody/memory", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ markdown: "- x" }),
    });
    expect(res.status).toBe(404);
  });

  it("内容超长（> 200KB）拒掉，不是默默截断", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/agents/default/memory", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ markdown: "x".repeat(200_001) }),
    });
    expect(res.status).toBe(400);
  });

  it("没有令牌一条都读不到（记忆里是用户的私人事实）", async () => {
    const host = makeHost();
    await host.memory.append("default", { content: "用户的手机号是 13800000000" });
    for (const [method, path] of [
      ["GET", "/v1/agents/default/memory"],
      ["PUT", "/v1/agents/default/memory"],
      ["GET", "/v1/agents/default/memory/versions"],
      ["POST", "/v1/agents/default/memory/restore"],
    ] as const) {
      const res = await host.app.request(path, method === "GET" ? { method } : { method, body: "{}" });
      expect(`${method} ${path} → ${res.status}`).toBe(`${method} ${path} → 401`);
    }
  });
});
