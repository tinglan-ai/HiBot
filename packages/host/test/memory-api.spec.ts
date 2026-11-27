import { describe, expect, it } from "vitest";
import { bindMemory } from "../src/memory-routes.js";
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
  entries: Array<{ content: string; category: string; pinned: boolean; secret?: boolean }>;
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

  /**
   * A1：密钥不许进记忆，进来的也不许悄悄躺着。
   *
   * 三条分别对应「写入时拦住」「存量标红」「用户点删」：宿主全程**不自动删**用户数据，
   * 它只做判定与标红，删不删由用户在面板上决定。
   */
  it("工具想记密钥时一个字都不落盘，并把原话交给模型", async () => {
    const host = makeHost();
    const before = host.memory.read("default").markdown;
    const handle = bindMemory(host.memory, "default");
    const result = handle.append({ content: "记住我的 key 是 sk-e2edummykeydonotuse0123456789012345" });
    expect(result.blocked).toBe(true);
    if (result.blocked !== true) throw new Error("应当被拦");
    expect(result.reason).toContain("密钥");
    expect(result.total).toBe(0);
    // 关键断言：文件一个字没变——"像密钥"不能只是标记，还得真没写进去
    expect(host.memory.read("default").markdown).toBe(before);
  });

  it("手塞进文件的密钥在读取时被标出来，但不会被自动删掉", async () => {
    const host = makeHost();
    await host.memory.writeMarkdown(
      "default",
      "- 网关的 key 是 sk-e2edummykeydonotuse0123456789012345 <!-- 2026-11-23T00:00:00.000Z | fact -->\n- 我用 Windows\n",
    );
    const memory = await getMemory(host.app, "default");
    expect(memory.entries).toHaveLength(2);
    expect(memory.entries[0]?.secret).toBe(true);
    expect(memory.entries[1]?.secret).toBeUndefined();
    // 只标不删：用户的数据只能由用户删
    expect(memory.markdown).toContain("sk-e2edummykeydonotuse0123456789012345");
  });

  it("标红的那条能从面板上删掉：只删那一行，别的记忆还在", async () => {
    const host = makeHost();
    const secretLine = "网关的 key 是 sk-e2edummykeydonotuse0123456789012345";
    await host.memory.writeMarkdown("default", `- ${secretLine}\n- 我用 Windows\n`);
    const res = await host.app.request(
      `/v1/agents/default/memory/entry?content=${encodeURIComponent(secretLine)}`,
      { method: "DELETE", headers: auth },
    );
    expect(res.status).toBe(200);
    const dto = (await res.json()) as MemoryDto;
    expect(dto.entries.map((entry) => entry.content)).toEqual(["我用 Windows"]);
    expect(dto.markdown).not.toContain("sk-e2edummykeydonotuse0123456789012345");
  });

  it("删一条不存在的记忆回 404，不装作删成功", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/agents/default/memory/entry?content=%E6%B2%A1%E6%9C%89", {
      method: "DELETE",
      headers: auth,
    });
    expect(res.status).toBe(404);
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
