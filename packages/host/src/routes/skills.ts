import { mkdirSync, renameSync, rmSync, writeFileSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Hono } from "hono";
import {
  API_PREFIX,
  EnableSkillInput,
  ImportSkillInput,
  SkillDetail,
  SkillList,
  SkillSummary,
  makeProblem,
} from "@hibot/protocol";
import type { AgentSkillsRepo, AgentsRepo } from "../ports.js";
import {
  MAX_SKILL_BODY_BYTES,
  MAX_SKILL_FILE_BYTES,
  isValidSkillId,
  parseSkillFrontmatter,
  resolveSkillHome,
  safeReferencePath,
  scanSkills,
  type SkillRecord,
} from "../skills.js";

const IMPORT_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;

function firstIssue(issues: ReadonlyArray<{ message: string }>): string {
  return issues[0]?.message ?? "技能文件格式不对。";
}

function summary(record: SkillRecord, enabled?: boolean): SkillSummary {
  return SkillSummary.parse({
    id: record.id,
    name: record.name,
    description: record.description,
    tags: record.tags,
    tools: record.tools,
    bodyBytes: record.bodyBytes,
    valid: record.valid,
    ...(record.invalidReason === undefined ? {} : { invalidReason: record.invalidReason }),
    ...(record.ignoredKeys.length === 0 ? {} : { ignoredKeys: record.ignoredKeys }),
    ...(record.unknownTools.length === 0 ? {} : { unknownTools: record.unknownTools }),
    ...(record.missingFile === undefined ? {} : { missingFile: record.missingFile }),
    ...(record.path === undefined ? {} : { path: record.path }),
    ...(enabled === undefined ? {} : { enabled }),
  });
}

function missingRecord(id: string, root: string): SkillRecord {
  return {
    id,
    name: id,
    description: "",
    tools: [],
    tags: [],
    ignoredKeys: [],
    unknownTools: [],
    body: "",
    bodyBytes: 0,
    path: join(root, id, "SKILL.md"),
    references: [],
    valid: false,
    invalidReason: "missing_skill_md",
    missingFile: true,
  };
}

function isInside(parent: string, target: string): boolean {
  const rel = relative(parent, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function validateImportPath(path: string): boolean {
  if (!IMPORT_PATH.test(path) || !path.endsWith(".md")) return false;
  const parts = path.split("/");
  if (parts.some((part) => part === "." || part === ".." || part.toLowerCase() === "scripts")) return false;
  return parts.length === 2 && parts[1] === "SKILL.md"
    || parts.length >= 3 && parts[1] === "references";
}

function importSkillId(path: string): string | null {
  const parts = path.split("/");
  if (parts.length < 2 || parts[1] !== "SKILL.md" && parts[1] !== "references") return null;
  const id = parts[0] ?? "";
  return isValidSkillId(id) ? id : null;
}

export interface SkillRouteDeps {
  homeDir: string;
  skills: AgentSkillsRepo;
  agents: Pick<AgentsRepo, "get">;
}

export function createSkillRoutes(deps: SkillRouteDeps): Hono {
  const app = new Hono();
  const skillsRoot = resolveSkillHome(deps.homeDir);

  app.get(`${API_PREFIX}/skills`, (c) => {
    const agentId = c.req.query("agentId")?.trim() || undefined;
    const records = new Map(scanSkills(deps.homeDir).map((record) => [record.id, record]));
    const enabledIds = new Set(agentId === undefined ? [] : deps.skills.listEnabled(agentId));
    if (agentId !== undefined) {
      for (const id of enabledIds) if (!records.has(id)) records.set(id, missingRecord(id, skillsRoot));
    }
    const list = [...records.values()]
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .map((record) => summary(record, agentId === undefined ? undefined : enabledIds.has(record.id)));
    return c.json(SkillList.parse({ skills: list }));
  });

  app.get(`${API_PREFIX}/skills/:id`, (c) => {
    const id = c.req.param("id");
    const record = scanSkills(deps.homeDir).find((item) => item.id === id);
    if (record === undefined) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个技能。" }), 404);
    return c.json(SkillDetail.parse({ ...summary(record), body: record.body, references: record.references, path: record.path }));
  });

  app.post(`${API_PREFIX}/skills/:id/enable`, async (c) => {
    const id = c.req.param("id");
    if (!isValidSkillId(id)) return c.json(makeProblem("VALIDATION_FAILED", { detail: "技能 id 不合法。" }), 400);
    const parsed = EnableSkillInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(makeProblem("VALIDATION_FAILED", { detail: firstIssue(parsed.error.issues) }), 400);
    if (deps.agents.get(parsed.data.agentId) === null) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
    deps.skills.setEnabled(parsed.data.agentId, id, parsed.data.enabled);
    return c.json({ enabled: parsed.data.enabled });
  });

  app.delete(`${API_PREFIX}/skills/:id/enable`, (c) => {
    const id = c.req.param("id");
    const agentId = c.req.query("agentId")?.trim() ?? "";
    if (!isValidSkillId(id) || agentId === "") return c.json(makeProblem("VALIDATION_FAILED", { detail: "需要合法的技能 id 和 agentId。" }), 400);
    if (deps.agents.get(agentId) === null) return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个 Bot。" }), 404);
    deps.skills.setEnabled(agentId, id, false);
    return c.body(null, 204);
  });

  app.delete(`${API_PREFIX}/skills/:id`, (c) => {
    const id = c.req.param("id");
    if (!isValidSkillId(id)) return c.json(makeProblem("VALIDATION_FAILED", { detail: "技能 id 不合法。" }), 400);
    const skillDir = join(skillsRoot, id);
    let root: string;
    let target: string;
    try {
      const info = lstatSync(skillDir);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        return c.json(makeProblem("VALIDATION_FAILED", { detail: "技能目录必须是技能根目录下的普通目录。" }), 400);
      }
      root = realpathSync(skillsRoot);
      target = realpathSync(skillDir);
    } catch {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个技能。" }), 404);
    }
    if (!isInside(root, target)) return c.json(makeProblem("VALIDATION_FAILED", { detail: "技能路径不在技能目录内。" }), 400);
    try {
      rmSync(target, { recursive: true, force: false });
    } catch {
      return c.json(makeProblem("NOT_FOUND", { detail: "找不到这个技能。" }), 404);
    }
    deps.skills.removeSkill(id);
    return c.body(null, 204);
  });

  app.post(`${API_PREFIX}/skills/import`, async (c) => {
    const parsed = ImportSkillInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json(makeProblem("VALIDATION_FAILED", { detail: firstIssue(parsed.error.issues) }), 400);
    const files = parsed.data.files;
    const ids = new Set<string>();
    const seenPaths = new Set<string>();
    for (const file of files) {
      if (!validateImportPath(file.path) || Buffer.byteLength(file.content, "utf8") > MAX_SKILL_FILE_BYTES || seenPaths.has(file.path)) {
        return c.json(makeProblem("VALIDATION_FAILED", { detail: "导入文件路径或大小不合法。" }), 400);
      }
      seenPaths.add(file.path);
      const id = importSkillId(file.path);
      if (id === null) return c.json(makeProblem("VALIDATION_FAILED", { detail: "导入必须包含 <id>/SKILL.md。" }), 400);
      ids.add(id);
    }
    if (ids.size !== 1) return c.json(makeProblem("VALIDATION_FAILED", { detail: "一次只能导入一个技能目录。" }), 400);
    const id = [...ids][0] as string;
    const main = files.find((file) => file.path === `${id}/SKILL.md`);
    if (main === undefined) return c.json(makeProblem("VALIDATION_FAILED", { detail: "缺少 SKILL.md。" }), 400);
    const parsedMain = parseSkillFrontmatter(main.content);
    if (parsedMain.error || !parsedMain.meta.name || parsedMain.meta.name !== id || parsedMain.body.trim() === "" || Buffer.byteLength(parsedMain.body, "utf8") > MAX_SKILL_BODY_BYTES) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: parsedMain.error ?? "SKILL.md 正文或名称不合法。" }), 400);
    }
    const target = join(skillsRoot, id);
    if (lstatSync(skillsRoot, { throwIfNoEntry: false }) && lstatSync(target, { throwIfNoEntry: false })) {
      return c.json(makeProblem("CONFLICT", { detail: "这个技能已经存在。" }), 409);
    }
    mkdirSync(skillsRoot, { recursive: true });
    const temp = join(skillsRoot, `.import-${id}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      mkdirSync(temp, { recursive: true });
      for (const file of files) {
        const rel = file.path.slice(id.length + 1);
        if (rel === "") continue;
        if (rel !== "SKILL.md" && !safeReferencePath(rel.replace(/^references\//u, ""))) {
          throw new Error("bad path");
        }
        const destination = resolve(temp, rel);
        if (!isInside(resolve(temp), destination)) throw new Error("bad path");
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, file.content, "utf8");
      }
      renameSync(temp, target);
    } catch {
      rmSync(temp, { recursive: true, force: true });
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "导入技能失败。" }), 400);
    }
    const record = scanSkills(deps.homeDir).find((item) => item.id === id);
    if (record === undefined) return c.json(makeProblem("INTERNAL", { detail: "导入后读取技能失败。" }), 500);
    return c.json(summary(record), 201);
  });

  return app;
}

