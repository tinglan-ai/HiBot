import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { ALL_TOOLS } from "@hibot/tools";

export const MAX_SKILL_BODY_BYTES = 8192;
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
const ID_PATTERN = /^(?:[a-z0-9][a-z0-9-]{0,62}[a-z0-9]|[a-z0-9])$/u;
const RESERVED_IDS = new Set([
  "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);
const REFERENCE_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
const TOOL_NAMES = new Set(ALL_TOOLS.map((tool) => tool.name));

export interface SkillMeta {
  name: string | undefined;
  description: string | undefined;
  tools: string[];
  tags: string[];
  ignoredKeys: string[];
  unknownTools: string[];
}

export type SkillInvalidReason =
  | "missing_skill_md"
  | "missing_frontmatter"
  | "bad_frontmatter"
  | "missing_name"
  | "name_mismatch"
  | "empty_body"
  | "body_too_large";

export interface SkillRecord {
  id: string;
  name: string;
  description: string;
  tools: string[];
  tags: string[];
  ignoredKeys: string[];
  unknownTools: string[];
  body: string;
  bodyBytes: number;
  path: string;
  references: string[];
  valid: boolean;
  invalidReason?: SkillInvalidReason;
  missingFile?: boolean;
}

export interface ParsedFrontmatter {
  meta: SkillMeta;
  body: string;
  error?: "missing_frontmatter" | "bad_frontmatter";
}

function parseListValue(value: string): string[] | null {
  const trimmed = value.trim();
  if (trimmed === "") return [];
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return [];
  if (/[[\]{}&*!|>\t'"`]/u.test(inner)) return null;
  const items = inner.split(",").map((item) => item.trim());
  if (items.some((item) => item === "")) return null;
  return items;
}

export function parseSkillFrontmatter(raw: string): ParsedFrontmatter {
  const source = raw.replace(/^\uFEFF/u, "");
  const lines = source.split(/\r?\n/u);
  const empty: SkillMeta = { name: undefined, description: undefined, tools: [], tags: [], ignoredKeys: [], unknownTools: [] };
  if (lines[0] !== "---") return { meta: empty, body: "", error: "missing_frontmatter" };
  const end = lines.indexOf("---", 1);
  if (end < 0) return { meta: empty, body: "", error: "bad_frontmatter" };

  const values = new Map<string, string | string[]>();
  const ignoredKeys: string[] = [];
  const frontmatter = lines.slice(1, end);
  for (let index = 0; index < frontmatter.length; index += 1) {
    const line = frontmatter[index] ?? "";
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ ]*(.*))?$/u.exec(line);
    if (!match) return { meta: empty, body: lines.slice(end + 1).join("\n").trimEnd(), error: "bad_frontmatter" };
    const key = match[1] ?? "";
    const value = match[2] ?? "";
    if (values.has(key) || ignoredKeys.includes(key) || /\t/u.test(line)) {
      return { meta: empty, body: "", error: "bad_frontmatter" };
    }
    if (/[{}&*!|>'"`]/u.test(value) && value !== ">" && value !== "|") {
      return { meta: empty, body: "", error: "bad_frontmatter" };
    }
    if (!["name", "description", "tools", "tags"].includes(key)) {
      // auto_activate_for is intentionally ignored because HiBot has no App context.
      ignoredKeys.push(key);
      if (value === ">" || value === "|") {
        while (index + 1 < frontmatter.length && /^ +\S/u.test(frontmatter[index + 1] ?? "")) index += 1;
      } else if (value === "") {
        while (index + 1 < frontmatter.length && /^ +-/u.test(frontmatter[index + 1] ?? "")) index += 1;
      }
      continue;
    }
    if (value === ">" || value === "|") {
      const block: string[] = [];
      while (index + 1 < frontmatter.length && /^ +\S/u.test(frontmatter[index + 1] ?? "")) {
        const blockLine = frontmatter[index + 1] ?? "";
        if (/\t/u.test(blockLine)) return { meta: empty, body: "", error: "bad_frontmatter" };
        block.push(blockLine.trim());
        index += 1;
      }
      values.set(key, block.join(value === ">" ? " " : "\n").trim());
      continue;
    }
    if (value === "") {
      const block: string[] = [];
      let cursor = index + 1;
      while (cursor < frontmatter.length && /^ +/u.test(frontmatter[cursor] ?? "")) {
        const item = frontmatter[cursor] ?? "";
        if (/^ +-[ ]+[^\s].*$/u.test(item)) {
          const listItem = item.replace(/^ +-[ ]+/u, "").trim();
          if (/[{}&*!|>'"`\t]/u.test(listItem)) return { meta: empty, body: "", error: "bad_frontmatter" };
          block.push(listItem);
        } else if (item.trim() !== "" && !item.trimStart().startsWith("#")) {
          return { meta: empty, body: "", error: "bad_frontmatter" };
        }
        cursor += 1;
      }
      if (block.length > 0) {
        values.set(key, block);
        index = cursor - 1;
      } else {
        values.set(key, "");
      }
      continue;
    }
    if ((key === "tools" || key === "tags") && value.startsWith("[")) {
      const parsed = parseListValue(value);
      if (parsed === null) return { meta: empty, body: "", error: "bad_frontmatter" };
      values.set(key, parsed);
    } else if ((key === "tools" || key === "tags") && value !== "") {
      return { meta: empty, body: "", error: "bad_frontmatter" };
    } else if (key !== "description" && /[[\]{}&*!|>'"`]/u.test(value)) {
      return { meta: empty, body: "", error: "bad_frontmatter" };
    } else {
      values.set(key, value.trim());
    }
  }

  const asString = (key: string): string | undefined => {
    const value = values.get(key);
    return typeof value === "string" ? value : undefined;
  };
  const asList = (key: string): string[] => {
    const value = values.get(key);
    if (value === undefined) return [];
    if (Array.isArray(value)) return value;
    const parsed = parseListValue(value);
    return parsed ?? [value];
  };
  const requestedTools = asList("tools");
  const meta: SkillMeta = {
    name: asString("name"),
    description: asString("description"),
    tools: requestedTools.filter((name) => TOOL_NAMES.has(name)),
    tags: asList("tags"),
    ignoredKeys,
    unknownTools: requestedTools.filter((name) => !TOOL_NAMES.has(name)),
  };
  return { meta, body: lines.slice(end + 1).join("\n").trimEnd() };
}

export function isValidSkillId(id: string): boolean {
  return ID_PATTERN.test(id) && !RESERVED_IDS.has(id) && id !== "." && id !== "..";
}

export function resolveSkillHome(homeDir = process.env.HIBOT_HOME ?? join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".hibot")): string {
  return join(homeDir, "skills");
}

function inside(parent: string, target: string): boolean {
  const rel = relative(parent, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function safeSkillDir(skillsRoot: string, skillDir: string): boolean {
  try {
    const root = realpathSync(skillsRoot);
    const target = realpathSync(skillDir);
    return inside(root, target);
  } catch {
    return false;
  }
}

export function safeReferencePath(path: string): boolean {
  return REFERENCE_PATTERN.test(path) && path.split("/").every((part) => part !== "." && part !== "..");
}

export function readSkillBodyOrRef(skillDir: string, path?: string): string {
  // The caller must hand us a real skill directory.  Checking only the
  // resolved target would allow a symlinked skill directory to escape the
  // scanned skills root.
  let skillInfo;
  try {
    skillInfo = lstatSync(skillDir);
  } catch {
    throw new Error("NOT_FOUND: 找不到技能目录");
  }
  if (!skillInfo.isDirectory() || skillInfo.isSymbolicLink()) {
    throw new Error("BAD_ARGS: 技能目录无效");
  }
  let canonicalSkillDir: string;
  try {
    canonicalSkillDir = realpathSync(skillDir);
  } catch {
    throw new Error("NOT_FOUND: 找不到技能目录");
  }
  const relativePath = path === undefined ? "SKILL.md" : `references/${path}`;
  if (path !== undefined && (!safeReferencePath(path) || path.split("/").some((segment) => segment.toLowerCase() === "scripts"))) {
    throw new Error("BAD_ARGS: 技能参考文件路径无效，不能读取越界路径或 scripts/");
  }
  const target = resolve(canonicalSkillDir, relativePath);
  if (!inside(canonicalSkillDir, target)) throw new Error("BAD_ARGS: 技能文件路径越界");
  const root = canonicalSkillDir;
  const segments = relative(root, target).split(sep);
  let current = root;
  let info;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    try {
      info = lstatSync(current);
    } catch {
      throw new Error("NOT_FOUND: 找不到技能文件");
    }
    if (info.isSymbolicLink()) throw new Error("BAD_ARGS: 只允许读取普通文件");
    if (index < segments.length - 1 && !info.isDirectory()) throw new Error("BAD_ARGS: 技能文件路径无效");
  }
  if (!info?.isFile()) throw new Error("BAD_ARGS: 只允许读取普通文件");
  if (info.size > MAX_SKILL_FILE_BYTES) throw new Error("BAD_ARGS: 技能文件超过 256KB 上限");
  const raw = readFileSync(target, "utf8");
  if (path !== undefined) return raw;
  const parsed = parseSkillFrontmatter(raw);
  if (parsed.error) throw new Error(`BAD_ARGS: ${parsed.error}`);
  if (Buffer.byteLength(parsed.body, "utf8") > MAX_SKILL_BODY_BYTES) throw new Error("BAD_ARGS: 技能正文超过 8KB 上限");
  return parsed.body;
}

function listReferences(skillDir: string): string[] {
  const root = join(skillDir, "references");
  try {
    const info = lstatSync(root);
    if (!info.isDirectory() || info.isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (!safeReferencePath(rel)) continue;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) found.push(rel);
    }
  };
  walk(root, "");
  return found.toSorted();
}

export function scanSkills(homeDir: string): SkillRecord[] {
  const skillsRoot = resolveSkillHome(homeDir);
  let entries;
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => {
    const id = entry.name;
    const skillDir = join(skillsRoot, id);
    const file = join(skillDir, "SKILL.md");
    const invalid = (reason: SkillInvalidReason): SkillRecord => ({
      id,
      name: id,
      description: "",
      tools: [],
      tags: [],
      ignoredKeys: [],
      unknownTools: [],
      body: "",
      bodyBytes: 0,
      path: file,
      references: [],
      valid: false,
      invalidReason: reason,
    });
    if (!isValidSkillId(id) || !safeSkillDir(skillsRoot, skillDir)) return invalid("missing_skill_md");
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile()) return invalid("missing_skill_md");
      const raw = readFileSync(file, "utf8");
      const parsed = parseSkillFrontmatter(raw);
      if (parsed.error) return { ...invalid(parsed.error), body: parsed.body };
      const body = parsed.body;
      const bodyBytes = Buffer.byteLength(body, "utf8");
      let invalidReason: SkillInvalidReason | undefined;
      if (!parsed.meta.name) invalidReason = "missing_name";
      else if (parsed.meta.name !== id) invalidReason = "name_mismatch";
      else if (body.trim() === "") invalidReason = "empty_body";
      else if (bodyBytes > MAX_SKILL_BODY_BYTES) invalidReason = "body_too_large";
      return {
        id,
        name: parsed.meta.name ?? id,
        description: parsed.meta.description ?? "",
        tools: parsed.meta.tools,
        tags: parsed.meta.tags,
        ignoredKeys: parsed.meta.ignoredKeys,
        unknownTools: parsed.meta.unknownTools,
        body,
        bodyBytes,
        path: file,
        references: listReferences(skillDir),
        valid: invalidReason === undefined,
        ...(invalidReason === undefined ? {} : { invalidReason }),
      };
    } catch {
      return invalid("missing_skill_md");
    }
  }).toSorted((a, b) => a.id.localeCompare(b.id));
}

export function parseSkillInvocation(text: string, enabledIds: ReadonlySet<string>): { id: string; args: string } | null {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text.trimStart());
  if (!match) return null;
  const id = match[1] ?? "";
  if (!isValidSkillId(id) || !enabledIds.has(id)) return null;
  return { id, args: (match[2] ?? "").trim() };
}

export function composeSkillInvocation(body: string, args: string): string {
  return args.trim() === "" ? body : `${body}\n\n用户参数：${args.trim()}`;
}

export function skillCatalogLines(skills: readonly Pick<SkillRecord, "name" | "description">[]): string {
  if (skills.length === 0) return "";
  return `可用技能（需要时用 read_skill 读取正文）：\n${skills.map((skill) => `- ${skill.name}${skill.description ? `：${skill.description}` : ""}`).join("\n")}`;
}

export function intersectSkillTools<T extends { name: string }>(allTools: readonly T[], selected: readonly T[], declared: readonly string[]): T[] {
  if (declared.length === 0) return [...selected];
  const allowed = new Set(selected.map((tool) => tool.name));
  const requested = new Set(declared);
  return allTools.filter((tool) => allowed.has(tool.name) && requested.has(tool.name));
}

export function skillDirectoryName(skillDir: string): string {
  return basename(skillDir);
}
