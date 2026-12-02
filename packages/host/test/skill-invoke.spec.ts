import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatRequest, LlmEvent, LlmProvider } from "@hibot/llm";
import { defaultMigrationsDir, migrate, openDb } from "@hibot/store";
import { parseSkillInvocation } from "../src/skills.js";
import { auth, createSession, makeHost } from "./helpers.js";

function putSkill(homeDir: string, content: string): void {
  const directory = join(homeDir, "skills", "guide");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), content, "utf8");
}

function captureProvider(seen: ChatRequest[]): LlmProvider {
  return {
    id: "skill-invoke-capture",
    async *chat(request): AsyncGenerator<LlmEvent, void, void> {
      seen.push(request);
      yield { type: "text_delta", text: "done" };
      yield { type: "done", finishReason: "stop" };
    },
  };
}

async function createAgent(app: ReturnType<typeof makeHost>["app"], name: string): Promise<string> {
  const response = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { agent: { id: string } }).agent.id;
}

describe("explicit skill invocation", () => {
  it("only recognizes an enabled first token and leaves path-like text untouched", () => {
    const enabled = new Set(["guide"]);
    expect(parseSkillInvocation("/guide 参数一", enabled)).toEqual({ id: "guide", args: "参数一" });
    expect(parseSkillInvocation("先看 /guide", enabled)).toBeNull();
    expect(parseSkillInvocation("/usr/bin", enabled)).toBeNull();
    expect(parseSkillInvocation("/etc/hosts", enabled)).toBeNull();
    expect(parseSkillInvocation("/unknown 参数", enabled)).toBeNull();
  });

  it("treats disabled, unknown, and path-like invocations as ordinary text", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-skill-ordinary-"));
    const requests: ChatRequest[] = [];
    try {
      putSkill(dataDir, "---\nname: guide\ndescription: ordinary text test\ntools: [read_file]\n---\n只在显式启用后注入的正文。\n");
      const host = makeHost({ dataDir, provider: captureProvider(requests) });
      const sessionId = await createSession(host.app);

      const texts = ["/guide 未启用参数", "/missing 不存在参数", "/usr/bin/env"];
      for (const [index, text] of texts.entries()) {
        const response = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ text, clientMessageId: `skill-ordinary-${index}` }),
        });
        expect(response.status).toBe(200);
      }

      expect(requests).toHaveLength(texts.length);
      expect(requests.map((request) => request.messages.filter((message) => message.role === "user").at(-1)?.content))
        .toEqual(texts);
      expect(requests.every((request) => request.messages.some((message) => message.content.includes("只在显式启用后注入的正文。")) === false)).toBe(true);
      expect(host.messages.listBySession(sessionId).filter((message) => message.role === "user").map((message) => ({
        text: message.parts.find((part) => part.kind === "text")?.content,
        skillId: message.skillId,
        skillBody: message.skillBody,
      }))).toEqual(texts.map((text) => ({ text, skillId: null, skillBody: null })));
      host.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("persists one raw user message and isolates expanded body and tool narrowing per group Bot", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-skill-group-"));
    const requests: ChatRequest[] = [];
    try {
      putSkill(dataDir, "---\nname: guide\ndescription: group test\ntools: [run_command]\n---\n运行测试并输出结果。正文里提到 @Worker 但这不应改变点名。\n");
      const host = makeHost({ dataDir, provider: captureProvider(requests) });
      const second = await createAgent(host.app, "Worker");
      const groupResponse = await host.app.request("/v1/sessions", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ agentId: "default", participantIds: [second], title: "技能隔离" }),
      });
      expect(groupResponse.status).toBe(201);
      const groupId = ((await groupResponse.json()) as { session: { id: string } }).session.id;
      host.skills.setEnabled("default", "guide", true);

      const sentText = "/guide 查看文档";
      const sent = await host.app.request(`/v1/sessions/${groupId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: sentText, clientMessageId: "skill-group-1" }),
      });
      expect(sent.status).toBe(200);
      expect(requests).toHaveLength(2);

      const byAgent = new Map(requests.map((request) => {
        const system = request.messages.find((message) => message.role === "system")?.content ?? "";
        const agentId = system.includes("你叫「HiBot」") ? "default" : second;
        return [agentId, request] as const;
      }));
      const enabledRequest = byAgent.get("default");
      const disabledRequest = byAgent.get(second);
      expect(enabledRequest?.messages.find((message) => message.role === "user")?.content)
        .toContain("运行测试并输出结果。");
      expect(enabledRequest?.messages.find((message) => message.role === "user")?.content)
        .toContain("用户参数：查看文档");
      expect(disabledRequest?.messages.find((message) => message.role === "user")?.content).toBe(sentText);
      expect(enabledRequest?.tools?.map((tool) => tool.function.name)).toContain("run_command");
      expect(disabledRequest?.tools?.map((tool) => tool.function.name)).not.toContain("run_command");
      expect(enabledRequest?.messages.find((message) => message.role === "system")?.content)
        .toContain("guide：group test");
      expect(disabledRequest?.messages.find((message) => message.role === "system")?.content)
        .not.toContain("guide：group test");

      const stored = host.messages.listBySession(groupId);
      const userMessages = stored.filter((message) => message.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]?.parts.find((part) => part.kind === "text")?.content).toBe(sentText);
      expect(userMessages[0]?.skillId).toBe("guide");
      expect(userMessages[0]?.skillBody).toContain("运行测试并输出结果。");
      expect(userMessages[0]?.skillAgentIds).toEqual(["default"]);

      const beforeMentionedInvocation = requests.length;
      await host.app.request(`/v1/sessions/${groupId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "/guide @HiBot 只回答这个问题", clientMessageId: "skill-group-mentioned" }),
      });
      expect(requests).toHaveLength(beforeMentionedInvocation + 1);
      expect((host.messages.listBySession(groupId).filter((message) => message.role === "assistant").at(-1))?.authorAgentId)
        .toBe("default");
      putSkill(dataDir, "---\nname: guide\ndescription: group test\ntools: [run_command]\n---\n已更新的技能正文。\n");
      await host.app.request(`/v1/sessions/${groupId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "/guide 第二次参数", clientMessageId: "skill-group-2" }),
      });
      const defaultRequests = requests.filter((request) =>
        (request.messages.find((message) => message.role === "system")?.content ?? "").includes("你叫「HiBot」"),
      );
      const workerRequests = requests.filter((request) =>
        (request.messages.find((message) => message.role === "system")?.content ?? "").includes("你叫「Worker」"),
      );
      const defaultHistory = defaultRequests[2]?.messages.filter((message) => message.role === "user").map((message) => message.content) ?? [];
      expect(defaultHistory).toHaveLength(3);
      expect(defaultHistory[0]).toContain("运行测试并输出结果。");
      expect(defaultHistory[1]).toContain("@HiBot 只回答这个问题");
      expect(defaultHistory[2]).toContain("已更新的技能正文。");
      expect(workerRequests[1]?.messages.filter((message) => message.role === "user").map((message) => message.content))
        .toEqual([sentText, "/guide @HiBot 只回答这个问题", "/guide 第二次参数"]);

      // 历史消息使用发送时保存的 skill_body；停用后仍应还原旧正文，不被当前授权状态过滤。
      host.skills.setEnabled("default", "guide", false);
      await host.app.request(`/v1/sessions/${groupId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "普通问题", clientMessageId: "skill-group-3" }),
      });
      const latestDefault = requests.filter((request) =>
        (request.messages.find((message) => message.role === "system")?.content ?? "").includes("你叫「HiBot」"),
      ).at(-1);
      const latestDefaultHistory = latestDefault?.messages.filter((message) => message.role === "user").map((message) => message.content) ?? [];
      expect(latestDefaultHistory.join("\n---\n")).toContain("运行测试并输出结果。");
      const latestWorker = requests.filter((request) =>
        (request.messages.find((message) => message.role === "system")?.content ?? "").includes("你叫「Worker」"),
      ).at(-1);
      expect(latestWorker?.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n---\n"))
        .not.toContain("运行测试并输出结果。");
      expect(latestDefault?.tools?.map((tool) => tool.function.name)).toContain("read_skill");
      expect(latestDefault?.tools?.map((tool) => tool.function.name)).not.toEqual(enabledRequest?.tools?.map((tool) => tool.function.name));

      const missingHome = mkdtempSync(join(tmpdir(), "hibot-skill-missing-"));
      try {
        const missingHost = makeHost({ dataDir: missingHome });
        missingHost.skills.setEnabled("default", "gone", true);
        const listed = await missingHost.app.request("/v1/skills?agentId=default", { headers: auth });
        expect(await listed.json()).toMatchObject({ skills: [{ id: "gone", enabled: true, missingFile: true }] });
        const detail = await missingHost.app.request("/v1/skills/gone", { headers: auth });
        expect(detail.status).toBe(404);
        missingHost.db.close();
      } finally {
        rmSync(missingHome, { recursive: true, force: true });
      }
      host.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("upgrades a version-30 database through 0031 without changing existing messages", () => {
    const oldDir = mkdtempSync(join(tmpdir(), "hibot-migrations-30-"));
    const migrationFiles = readdirSync(defaultMigrationsDir()).filter((file) => /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0, 4)) <= 30);
    for (const file of migrationFiles) copyFileSync(join(defaultMigrationsDir(), file), join(oldDir, file));
    expect(migrationFiles).toHaveLength(30);
    const db = openDb(":memory:");
    try {
      expect(migrate(db, oldDir).to).toBe(30);
      db.exec("INSERT INTO sessions (id, agent_id, created_at, updated_at) VALUES ('old-session', 'default', 1, 1)");
      db.exec("INSERT INTO messages (id, session_id, role, seq, created_at, completed_at, skill_id, skill_body) VALUES ('old-message', 'old-session', 'user', 1, 1, NULL, NULL, NULL)");
      const result = migrate(db, defaultMigrationsDir());
      expect(result.applied).toContain("0031_message_skill_agents.sql");
      expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(33);
      expect((db.prepare("SELECT skill_agent_ids FROM messages WHERE id = 'old-message'").get() as { skill_agent_ids: string }).skill_agent_ids).toBe("[]");
      expect((db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((column) => column.name)).toContain("skill_agent_ids");
      expect(migrate(db, defaultMigrationsDir()).applied).toEqual([]);
    } finally {
      db.close();
      rmSync(oldDir, { recursive: true, force: true });
    }
  });

  it("applies 0029 and 0030 once and exposes skill snapshot columns", () => {
    const db = openDb(":memory:");
    const result = migrate(db, defaultMigrationsDir());
    const columns = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
    expect(result.applied).toContain("0029_agent_skills.sql");
    expect(result.applied).toContain("0030_turn_journal_skill.sql");
    expect(result.applied).toContain("0031_message_skill_agents.sql");
    expect(columns("messages")).toEqual(expect.arrayContaining(["skill_id", "skill_body", "skill_agent_ids"]));
    expect(columns("turn_journal")).toContain("active_skill");
    expect(columns("agent_skills")).toEqual(expect.arrayContaining(["agent_id", "skill_id", "enabled_at"]));
    const second = migrate(db, defaultMigrationsDir());
    expect(second.applied).toEqual([]);
    db.close();
  });
});
