import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createAgentSkillsRepo, createAgentsRepo, defaultMigrationsDir, migrate, openDb } from "@hibot/store";
import {
  isValidSkillId,
  parseSkillFrontmatter,
  readSkillBodyOrRef,
  safeReferencePath,
  scanSkills,
} from "../src/skills.js";
import { createSkillRoutes } from "../src/routes/skills.js";

const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "hibot-skills-"));
  tempRoots.push(root);
  return root;
}

function putSkill(homeDir: string, id: string, content: string): string {
  const directory = join(homeDir, "skills", id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), content, "utf8");
  return directory;
}

function skillFile(id: string, body = "做一件有用的事。", extra = ""): string {
  return `---\nname: ${id}\ndescription: 测试技能\ntools: [read_file, unknown_tool]\ntags: [test, qa]\n${extra}---\n${body}`;
}

function makeRoutes(homeDir: string) {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const agents = createAgentsRepo(db);
  agents.ensureDefault();
  const skills = createAgentSkillsRepo(db);
  const app = new Hono();
  app.route("/", createSkillRoutes({ homeDir, agents, skills }));
  return { app, db, agents, skills };
}

async function requestJson(app: Hono, path: string, method = "GET", body?: unknown): Promise<{ response: Response; json: Record<string, unknown> }> {
  const response = await app.request(path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { response, json: (await response.json()) as Record<string, unknown> };
}

describe("技能文件解析与路径边界", () => {
  it("只接受小写安全 id，拒绝路径和 Windows 保留名", () => {
    for (const id of ["a", "weekly-report", "a".repeat(64)]) expect(isValidSkillId(id)).toBe(true);
    for (const id of ["", ".", "..", "../x", "A", "has space", "a_b", "con", "nul", "com1", "lpt9", "a".repeat(65)]) {
      expect(isValidSkillId(id), id).toBe(false);
    }
  });

  it("解析 BOM、YAML-lite 多行字段并记录忽略键和未知工具", () => {
    const parsed = parseSkillFrontmatter(
      `\uFEFF---\nname: notes\ndescription: >\n  第一行说明\n  第二行说明\ntools: [read_file, unknown_tool]\ntags:\n  - writing\nauto_activate_for:\n  - report\nversion: 1\n---\n正文保留\n`,
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.meta.name).toBe("notes");
    expect(parsed.meta.description).toBe("第一行说明 第二行说明");
    expect(parsed.meta.tools).toContain("read_file");
    expect(parsed.meta.tools).not.toContain("unknown_tool");
    expect(parsed.meta.unknownTools).toEqual(["unknown_tool"]);
    expect(parsed.meta.tags).toEqual(["writing"]);
    expect(parsed.meta.ignoredKeys).toEqual(["auto_activate_for", "version"]);
    expect(parsed.body).toBe("正文保留");
  });

  it("普通英文描述允许冒号、短横线和括号", () => {
    const parsed = parseSkillFrontmatter("---\nname: notes\ndescription: Review: check - docs (weekly)\n---\n正文");
    expect(parsed.error).toBeUndefined();
    expect(parsed.meta.description).toBe("Review: check - docs (weekly)");
  });

  it("区分缺失 frontmatter 和不支持的语法", () => {
    expect(parseSkillFrontmatter("plain body").error).toBe("missing_frontmatter");
    expect(parseSkillFrontmatter("---\nname: [bad\n---\nbody").error).toBe("bad_frontmatter");
    expect(parseSkillFrontmatter("---\nname: no-close\nbody").error).toBe("bad_frontmatter");
  });

  it("扫描时分别标注无效 name、正文和 frontmatter，且按 UTF-8 字节拒绝超限", () => {
    const homeDir = tempRoot();
    putSkill(homeDir, "missing-name", "---\ndescription: no name\n---\n正文");
    putSkill(homeDir, "wrong-name", skillFile("other"));
    putSkill(homeDir, "empty-body", skillFile("empty-body", "  \n"));
    putSkill(homeDir, "bad-meta", "---\nname: [bad\n---\n正文");
    putSkill(homeDir, "large", skillFile("large", "界".repeat(2731)));
    putSkill(homeDir, "maximum", skillFile("maximum", "a".repeat(8192)));

    const records = new Map(scanSkills(homeDir).map((record) => [record.id, record]));
    expect(records.get("missing-name")?.invalidReason).toBe("missing_name");
    expect(records.get("wrong-name")?.invalidReason).toBe("name_mismatch");
    expect(records.get("empty-body")?.invalidReason).toBe("empty_body");
    expect(records.get("bad-meta")?.invalidReason).toBe("bad_frontmatter");
    expect(records.get("large")?.invalidReason).toBe("body_too_large");
    expect(records.get("large")?.bodyBytes).toBeGreaterThan(8192);
    expect(records.get("maximum")?.valid).toBe(true);
    expect(records.get("maximum")?.bodyBytes).toBe(8192);
  });

  it("只读取合法 references 普通文件，不允许越界、scripts 或符号链接", () => {
    const homeDir = tempRoot();
    const directory = putSkill(homeDir, "docs", skillFile("docs"));
    const references = join(directory, "references");
    mkdirSync(references);
    writeFileSync(join(references, "guide.md"), "指南", "utf8");
    writeFileSync(join(directory, "private.md"), "私有", "utf8");

    expect(safeReferencePath("guide.md")).toBe(true);
    expect(safeReferencePath("nested/guide.md")).toBe(true);
    for (const path of ["../private.md", "./guide.md", "nested\\guide.md", "a b.md"]) {
      expect(safeReferencePath(path), path).toBe(false);
    }
    expect(readSkillBodyOrRef(directory)).toBe("做一件有用的事。");
    expect(readSkillBodyOrRef(directory, "guide.md")).toBe("指南");
    expect(() => readSkillBodyOrRef(directory, "../private.md")).toThrow("BAD_ARGS");
    expect(() => readSkillBodyOrRef(directory, "scripts/run.md")).toThrow("BAD_ARGS");
    expect(() => readSkillBodyOrRef(directory, "Scripts/run.md")).toThrow("BAD_ARGS");
    expect(() => readSkillBodyOrRef(directory, "nested/scripts/run.md")).toThrow("BAD_ARGS");

    const outside = tempRoot();
    writeFileSync(join(outside, "secret.md"), "secret", "utf8");
    symlinkSync(outside, join(references, "linked"), "junction");
    expect(() => readSkillBodyOrRef(directory, "linked/secret.md")).toThrow("BAD_ARGS");
    expect(scanSkills(homeDir).find((record) => record.id === "docs")?.references).toEqual(["guide.md"]);
  });

  it("扫描忽略指向 skills 根目录外的技能 junction", () => {
    const homeDir = tempRoot();
    const outside = tempRoot();
    putSkill(outside, "escape", skillFile("escape"));
    const skillsRoot = join(homeDir, "skills");
    mkdirSync(skillsRoot, { recursive: true });
    symlinkSync(join(outside, "skills", "escape"), join(skillsRoot, "escape"), "junction");
    expect(scanSkills(homeDir)).toEqual([]);
  });
});

describe("技能 HTTP API", () => {
  it("导入、查询、启停并保留缺失文件的授权关系", async () => {
    const homeDir = tempRoot();
    const { app, db, skills } = makeRoutes(homeDir);
    const imported = await requestJson(app, "/v1/skills/import", "POST", {
      files: [
        { path: "weekly/SKILL.md", content: skillFile("weekly") },
        { path: "weekly/references/guide.md", content: "参考" },
      ],
    });
    expect(imported.response.status).toBe(201);
    expect(imported.json["id"]).toBe("weekly");

    const detail = await requestJson(app, "/v1/skills/weekly");
    expect(detail.response.status).toBe(200);
    expect(detail.json["references"]).toEqual(["guide.md"]);
    expect(detail.json["unknownTools"]).toEqual(["unknown_tool"]);

    const enabled = await requestJson(app, "/v1/skills/weekly/enable", "POST", { agentId: "default", enabled: true });
    expect(enabled.response.status).toBe(200);
    expect(skills.isEnabled("default", "weekly")).toBe(true);
    expect((await requestJson(app, "/v1/skills?agentId=default")).json["skills"]).toMatchObject([
      { id: "weekly", enabled: true, valid: true },
    ]);

    rmSync(join(homeDir, "skills", "weekly"), { recursive: true });
    const missing = await requestJson(app, "/v1/skills?agentId=default");
    expect(missing.json["skills"]).toMatchObject([{ id: "weekly", enabled: true, missingFile: true, valid: false }]);
    expect(skills.isEnabled("default", "weekly")).toBe(true);

    const disabled = await app.request("/v1/skills/weekly/enable?agentId=default", { method: "DELETE" });
    expect(disabled.status).toBe(204);
    expect(await disabled.text()).toBe("");
    expect(skills.isEnabled("default", "weekly")).toBe(false);
    expect((await app.request("/v1/skills/weekly", { method: "GET" })).status).toBe(404);
    db.close();
  });

  it("拒绝危险导入路径、重复路径、缺少主文件和超限正文", async () => {
    const { app, db } = makeRoutes(tempRoot());
    const main = skillFile("guarded");
    const invalidImports: unknown[] = [
      { files: [{ path: "guarded/README.md", content: "x" }] },
      { files: [{ path: "guarded/SKILL.md/nested.md", content: "x" }] },
      { files: [{ path: "guarded/references/../escape.md", content: "x" }] },
      { files: [{ path: "guarded/scripts/run.md", content: "x" }] },
      { files: [{ path: "guarded/Scripts/run.md", content: "x" }] },
      { files: [{ path: "guarded/references/private.md", content: "x" }] },
      { files: [{ path: "guarded/SKILL.md", content: main }, { path: "guarded/SKILL.md", content: main }] },
      { files: [{ path: "guarded/SKILL.md", content: skillFile("guarded", "界".repeat(2731)) }] },
    ];
    for (const body of invalidImports) {
      const response = await app.request("/v1/skills/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }

    const missingMain = await app.request("/v1/skills/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files: [{ path: "guarded/references/guide.md", content: "x" }] }),
    });
    expect(missingMain.status).toBe(400);
    db.close();
  });

  it("拒绝非法授权请求，磁盘删除拒绝 junction 且成功时级联清授权", async () => {
    const homeDir = tempRoot();
    const { app, db, agents, skills } = makeRoutes(homeDir);
    agents.create({ name: "Second" });
    expect((await app.request("/v1/skills/../enable", { method: "POST" })).status).toBe(404);
    expect((await app.request("/v1/skills/ghost/enable", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "ghost", enabled: true }),
    })).status).toBe(404);
    expect((await app.request("/v1/skills/ghost/enable?agentId=default", { method: "DELETE" })).status).toBe(204);

    const outside = tempRoot();
    putSkill(outside, "outside", skillFile("outside"));
    const skillsRoot = join(homeDir, "skills");
    mkdirSync(skillsRoot, { recursive: true });
    symlinkSync(join(outside, "skills", "outside"), join(skillsRoot, "outside"), "junction");
    expect((await app.request("/v1/skills/outside", { method: "DELETE" })).status).toBe(400);
    expect(scanSkills(outside).some((record) => record.id === "outside")).toBe(true);

    putSkill(homeDir, "remove-me", skillFile("remove-me"));
    skills.setEnabled("default", "remove-me", true);
    expect((await app.request("/v1/skills/remove-me", { method: "DELETE" })).status).toBe(204);
    expect(skills.isEnabled("default", "remove-me")).toBe(false);
    expect((await app.request("/v1/skills/remove-me", { method: "DELETE" })).status).toBe(404);
    db.close();
  });
});
