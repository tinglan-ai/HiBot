import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_MEMORY_VERSIONS, type MemoryCategory, type MemoryEntry, type MemoryVersion } from "@hibot/protocol";

/**
 * 长期记忆的存储层（《10-架构/03》§5）。
 *
 * **真相是一个 Markdown 文件**：`<home>/memory/<agentId>.md`。
 * 用户能用记事本打开、能 git diff、能直接删掉一行。没有"写库再同步文件"的双份真相。
 *
 * ## 为什么是行级操作而不是整体重写
 *
 * 用户在文件里加过自己的分组标题、自己的备注——整体重写会把它们吃掉，
 * 那"你能直接改"就成了空话。所以 `append` 只往列表末尾插一行、`remove` 只删那一行，
 * 只有"用户在界面里保存整份"（PUT）才整体覆盖。
 *
 * ## 版本快照
 *
 * 每次写之前把当前文件复制一份到 `memory/.history/<agentId>/<stamp>.md`，保留最近 30 份。
 * 回滚本身也留一份快照——否则回滚之后就再也回不去了。
 */

/** 一条记忆的行内元数据分隔符。用户手写的行没有这一段，按"其它 / 现在"处理。 */
const META_SEPARATOR = " | ";
const LINE_PATTERN = /^[-*]\s+(.+?)(?:\s*<!--\s*(.*?)\s*-->)?\s*$/u;
const CATEGORIES: ReadonlySet<string> = new Set(["fact", "preference", "project", "lesson", "other"]);

/** agentId 会被拼进路径：只认安全字符，杜绝 `../` 这类穿越 */
const SAFE_ID = /^[A-Za-z0-9_-]+$/u;

const HEADER = [
  "# HiBot 的记忆",
  "",
  "<!-- 每一条是一个列表项。行尾的注释是元数据（时间 | 分类 | pinned），删掉也能读。",
  "     这个文件由 HiBot 维护，但你随时可以改：改完在界面上点保存，或者直接编辑它。 -->",
  "",
].join("\n");

export interface MemoryStore {
  path: string;
  markdown: string;
  entries: MemoryEntry[];
}

export interface MemoryService {
  read(agentId: string): MemoryStore;
  writeMarkdown(agentId: string, markdown: string): MemoryStore;
  append(
    agentId: string,
    entry: { content: string; category?: MemoryCategory; pinned?: boolean },
  ): { entry: MemoryEntry; deduped: boolean; store: MemoryStore };
  remove(agentId: string, content: string): { removed: boolean; store: MemoryStore };
  versions(agentId: string): MemoryVersion[];
  restore(agentId: string, stamp: string): MemoryStore;
  /** 拼进系统提示的那段文字（已按预算截断）。没有记忆时返回空串。 */
  forPrompt(agentId: string, budgetChars: number): string;
}

function assertAgentId(agentId: string): void {
  if (!SAFE_ID.test(agentId)) {
    throw new Error(`记忆：agentId 不合法（${agentId}）。只允许字母、数字、下划线和短横线`);
  }
}

/** 一行正文里的内容先掐到 500 字：一条记忆只该讲一件事，写成长的应该拆开 */
const MAX_ENTRY_CHARS = 500;

function normalizeContent(content: string): string {
  return [...content.replace(/\s+/gu, " ").trim()].slice(0, MAX_ENTRY_CHARS).join("");
}

/**
 * 解析一行。认不出就当用户手写的普通条目（other / 现在）。
 *
 * 时间用 ISO 字符串存：文件是给人看的，一长串毫秒数字读不懂。
 */
function parseLine(line: string, rawFallback: number): MemoryEntry | null {
  // 文件 mtime 是浮点毫秒；协议里的时间戳是整数，统一在这里收口
  const fallbackTime = Math.round(rawFallback);
  const match = LINE_PATTERN.exec(line);
  if (match === null) return null;
  const content = normalizeContent(match[1] ?? "");
  if (content === "") return null;

  const meta = match[2];
  if (meta === undefined || meta === "") {
    return { content, category: "other", pinned: false, createdAt: fallbackTime, updatedAt: fallbackTime };
  }

  const parts = meta.split(META_SEPARATOR).map((part) => part.trim());
  const iso = parts[0] ?? "";
  const parsed = Date.parse(iso);
  const time = Number.isNaN(parsed) ? fallbackTime : parsed;
  const rawCategory = parts[1] ?? "";
  const category = (CATEGORIES.has(rawCategory) ? rawCategory : "other") as MemoryCategory;
  const pinned = parts.slice(2).some((part) => part.toLowerCase() === "pinned");

  return { content, category, pinned, createdAt: time, updatedAt: time };
}

/** 一份文件 → 条目。认不出的行直接跳过（用户手写的说明文字不该让整份记忆读不出来）。 */
function parseMarkdown(markdown: string, fallbackTime: number): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const entry = parseLine(line, fallbackTime);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

function metaOf(entry: MemoryEntry): string {
  const parts = [new Date(entry.updatedAt).toISOString(), entry.category];
  if (entry.pinned) parts.push("pinned");
  return parts.join(META_SEPARATOR);
}

function lineOf(entry: MemoryEntry): string {
  return `- ${entry.content} <!-- ${metaOf(entry)} -->`;
}

/** 严格按文件名排序 = 按时间排序（stamp 是 ISO 派生的） */
function stampOf(date: Date): string {
  return date.toISOString().replace(/[:.]/gu, "-");
}

export function createMemoryService(home: string): MemoryService {
  const root = join(home, "memory");
  const historyRoot = join(root, ".history");

  const fileOf = (agentId: string): string => join(root, `${agentId}.md`);
  const historyDirOf = (agentId: string): string => join(historyRoot, agentId);

  function ensureDirs(agentId: string): void {
    mkdirSync(historyDirOf(agentId), { recursive: true });
  }

  function readRaw(agentId: string): { markdown: string; updatedAt: number } {
    assertAgentId(agentId);
    const path = fileOf(agentId);
    if (!existsSync(path)) return { markdown: "", updatedAt: Date.now() };
    const markdown = readFileSync(path, "utf8");
    let updatedAt = Date.now();
    try {
      // 取整：mtimeMs 是浮点数（带小数毫秒），而协议里时间戳是整数。
      // 差这一点就会让 `AgentMemory.parse` 在接口层抛 500——UI 上表现为"记忆读不出来"。
      updatedAt = Math.round(statSync(path).mtimeMs);
    } catch {
      // 文件刚被删掉：用现在的时间兜底，解析不该因为这个失败
    }
    return { markdown, updatedAt };
  }

  /** 写之前留一份快照。失败不阻止这次写入——记忆丢了比历史丢了更糟。 */
  function snapshot(agentId: string): void {
    const path = fileOf(agentId);
    if (!existsSync(path)) return;
    try {
      ensureDirs(agentId);
      const dir = historyDirOf(agentId);
      const stamp = stampOf(new Date());
      writeFileSync(join(dir, `${stamp}.md`), readFileSync(path));
      const stamps = readdirSync(dir)
        .filter((name) => name.endsWith(".md"))
        .toSorted();
      for (const stale of stamps.slice(0, Math.max(0, stamps.length - MAX_MEMORY_VERSIONS))) {
        rmSync(join(dir, stale), { force: true });
      }
    } catch {
      // 快照失败只影响"能不能回滚"，不该让一次正常的记忆写入失败
    }
  }

  function writeRaw(agentId: string, markdown: string): MemoryStore {
    assertAgentId(agentId);
    snapshot(agentId);
    mkdirSync(root, { recursive: true });
    writeFileSync(fileOf(agentId), markdown, "utf8");
    return { path: fileOf(agentId), markdown, entries: parseMarkdown(markdown, Date.now()) };
  }

  return {
    read(agentId) {
      const { markdown, updatedAt } = readRaw(agentId);
      return { path: fileOf(agentId), markdown, entries: parseMarkdown(markdown, updatedAt) };
    },

    writeMarkdown(agentId, markdown) {
      return writeRaw(agentId, markdown);
    },

    append(agentId, input) {
      const content = normalizeContent(input.content);
      if (content === "") throw new Error("记忆内容不能为空");
      const current = this.read(agentId);
      const existing = current.entries.find((entry) => entry.content === content);
      if (existing !== undefined) {
        // 一模一样的内容不再写第二遍：重复记忆既吃 token 又没有任何新信息
        return { entry: existing, deduped: true, store: current };
      }
      const now = Date.now();
      const entry: MemoryEntry = {
        content,
        category: input.category ?? "other",
        pinned: input.pinned === true,
        createdAt: now,
        updatedAt: now,
      };
      const base = current.markdown.trim() === "" ? HEADER : current.markdown.replace(/\s*$/u, "");
      const next = `${base}\n${lineOf(entry)}\n`;
      return { entry, deduped: false, store: writeRaw(agentId, next) };
    },

    remove(agentId, rawContent) {
      const target = normalizeContent(rawContent);
      const current = this.read(agentId);
      if (!current.entries.some((entry) => entry.content === target)) {
        return { removed: false, store: current };
      }
      // 只删那一行：文件里用户自己加的分组标题与备注不动
      const kept = current.markdown
        .split(/\r?\n/u)
        .filter((line) => {
          const entry = parseLine(line, 0);
          return entry === null || entry.content !== target;
        })
        .join("\n");
      return { removed: true, store: writeRaw(agentId, kept) };
    },

    versions(agentId) {
      assertAgentId(agentId);
      const dir = historyDirOf(agentId);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => name.endsWith(".md"))
        .toSorted()
        .toReversed()
        .map((name) => {
          const stamp = name.slice(0, -".md".length);
          let bytes = 0;
          let createdAt = 0;
          try {
            const info = statSync(join(dir, name));
            bytes = info.size;
            createdAt = Math.round(info.mtimeMs);
          } catch {
            // 文件在这两次调用之间被清掉了：列出来但标 0，比直接消失好
          }
          return { stamp, createdAt, bytes };
        });
    },

    restore(agentId, stamp) {
      assertAgentId(agentId);
      if (!/^[A-Za-z0-9_-]+$/u.test(stamp)) throw new Error(`记忆：快照标识不合法（${stamp}）`);
      const source = join(historyDirOf(agentId), `${stamp}.md`);
      if (!existsSync(source)) throw new Error(`记忆：找不到这份快照（${stamp}）`);
      // writeRaw 会先给"当前内容"留一份快照——回滚本身也可再撤
      return writeRaw(agentId, readFileSync(source, "utf8"));
    },

    forPrompt(agentId, budgetChars) {
      const { entries } = this.read(agentId);
      if (entries.length === 0) return "";
      // 重要的先上，其余按新到旧：内容多的时候砍掉的一定是最不重要的那些
      const ordered = entries.toSorted((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
      const lines: string[] = [];
      let used = 0;
      for (const entry of ordered) {
        const line = `- ${entry.content}${entry.pinned ? "（重要）" : ""}`;
        if (used + line.length + 1 > budgetChars) break;
        lines.push(line);
        used += line.length + 1;
      }
      const hidden = entries.length - lines.length;
      const tail = hidden > 0 ? `\n（还有 ${hidden} 条没显示，用 recall 可以查）` : "";
      return `【你记得这些】\n${lines.join("\n")}${tail}`;
    },
  };
}
