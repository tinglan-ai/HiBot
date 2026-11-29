import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatRequest, LlmEvent, LlmProvider } from "@hibot/llm";
import { readSkillTool, listTools, selectToolsFor } from "@hibot/tools";
import { intersectSkillTools, readSkillBodyOrRef } from "../src/skills.js";
import { auth, makeHost, textEvents } from "./helpers.js";

function putSkill(homeDir: string, body: string, tools = "[read_file, run_command]"): void {
  const directory = join(homeDir, "skills", "guide");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), `---\nname: guide\ndescription: scoped test\ntools: ${tools}\n---\n${body}`, "utf8");
}

function captureProvider(seen: ChatRequest[]): LlmProvider {
  return {
    id: "skill-tools-capture",
    async *chat(request): AsyncGenerator<LlmEvent, void, void> {
      seen.push(request);
      yield* textEvents("done");
    },
  };
}

describe("skill tools and authorization intersection", () => {
  it("keeps ALL_TOOLS order and cannot add tools excluded by tier or policy", () => {
    const all = listTools();
    const selected = selectToolsFor({
      text: "读取文件并运行测试",
      tier: "readonly",
      hasLiveJobs: false,
      recentTools: [],
    });
    const result = intersectSkillTools(all, selected, ["run_command", "read_file", "request_tools", "read_skill"]);
    expect(result.map((tool) => tool.name)).toEqual(["read_file", "read_skill", "request_tools"]);

    const policyFiltered = result.filter((tool) => tool.name !== "read_file");
    expect(intersectSkillTools(all, policyFiltered, ["read_file", "request_tools"]).map((tool) => tool.name))
      .toEqual(["request_tools"]);
    expect(intersectSkillTools(all, selected, []).map((tool) => tool.name)).toEqual(selected.map((tool) => tool.name));
  });

  it("read_skill only reads enabled skills and rejects unsafe references", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "hibot-skill-tools-"));
    try {
      putSkill(homeDir, "guide body");
      mkdirSync(join(homeDir, "skills", "guide", "references"));
      writeFileSync(join(homeDir, "skills", "guide", "references", "readme.md"), "reference body", "utf8");
      const host = makeHost({ dataDir: homeDir });
      const enabled = host.skills;
      const response = await host.app.request("/v1/skills/guide/enable", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ agentId: "default", enabled: true }),
      });
      expect(response.status).toBe(200);

      const { ToolError } = await import("@hibot/tools");
      const context = {
        workspaceRoot: homeDir,
        tier: "readonly" as const,
        signal: new AbortController().signal,
        skills: {
          read(name: string, path?: string) {
            if (!enabled.isEnabled("default", name)) throw new Error("NOT_FOUND: 这个技能没有给这个 Bot 启用");
            return readSkillBodyOrRef(join(homeDir, "skills", name), path);
          },
        },
      };

      await expect(readSkillTool.execute({ name: "other" }, context)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(readSkillTool.execute({ name: "guide", path: "../outside.md" }, context)).rejects.toMatchObject({ code: "BAD_ARGS" });
      const withoutSkills = {
        workspaceRoot: homeDir,
        tier: "readonly" as const,
        signal: new AbortController().signal,
      };
      await expect(readSkillTool.execute({ name: "guide" }, withoutSkills)).rejects.toBeInstanceOf(ToolError);
      await expect(readSkillTool.execute({ name: "guide" }, context)).resolves.toMatchObject({ content: "guide body", truncated: false });
      await expect(readSkillTool.execute({ name: "guide", path: "readme.md" }, context)).resolves.toMatchObject({ content: "reference body" });
      host.db.close();
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("explicit invocation only narrows the enabled Bot turn after tier and policy filters", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-skill-turn-"));
    const requests: ChatRequest[] = [];
    try {
      putSkill(dataDir, "请读取文件并运行测试。", "[read_file, run_command, search_files]");
      writeFileSync(join(dataDir, "policy.json"), JSON.stringify({ disabledTools: ["search_files"] }), "utf8");
      const host = makeHost({ dataDir, provider: captureProvider(requests), tier: "readonly" });
      host.skills.setEnabled("default", "guide", true);
      const session = await (await host.app.request("/v1/sessions", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ agentId: "default" }),
      })).json() as { session: { id: string } };

      await host.app.request(`/v1/sessions/${session.session.id}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "/guide 只检查配置", clientMessageId: "skill-1" }),
      });
      const names = requests[0]?.tools?.map((tool) => tool.function.name) ?? [];
      expect(names).toContain("read_file");
      expect(names).toContain("read_skill");
      expect(names).toContain("request_tools");
      expect(names).not.toContain("run_command");
      expect(names).not.toContain("search_files");
      expect(requests[0]?.messages.find((message) => message.role === "user")?.content)
        .toBe("请读取文件并运行测试。\n\n用户参数：只检查配置");

      await host.app.request(`/v1/sessions/${session.session.id}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "普通问题", clientMessageId: "skill-2" }),
      });
      expect(requests[1]?.tools?.map((tool) => tool.function.name)).toContain("request_tools");
      expect(requests[1]?.tools?.map((tool) => tool.function.name)).not.toEqual(names);
      host.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

