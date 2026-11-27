import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import { assertWritable, hitsDenyDir, isFile, isInside } from "./sandbox.js";
import { ToolError, type ToolContext, type ToolDefinition, type ToolResult } from "./types.js";

/** 备份目录：在工作区根下，list_dir 会跳过（以 . 开头）。 */
const BACKUP_DIR = ".backup";
/** 同一个文件最多留几份备份。不设上限的话，改一百次就长出一百个文件。 */
const BACKUP_KEEP = 5;
/** 数目录条目时的硬上限：用户工作区里可能有几十万文件，数不完就不数 */
const MAX_COUNT_ENTRIES = 10_000;

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function atomicWrite(abs: string, content: string): void {
  // 先写临时文件再 rename：进程在写到一半被杀时，原文件仍然完整。
  // 直接 writeFileSync 会把文件截断成 0 字节再慢慢写，那半秒里崩了就是数据丢失。
  const tmp = join(dirname(abs), `.${basename(abs)}.hibot-tmp`);
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, abs);
}

/**
 * 覆盖前留一份备份。
 *
 * 模型的"帮我改一下"有可能把整段删掉，而用户手里没有别的副本。
 * 备份放在工作区里（可见、可自己删），不是为了"悄悄兜底"，是为了用户能自己找回来。
 */
function backupExisting(workspaceRoot: string, abs: string): string | null {
  if (!isFile(abs)) return null;
  const rel = relative(workspaceRoot, abs);
  const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const dest = join(workspaceRoot, BACKUP_DIR, `${rel}.${stamp}.bak`);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(abs, dest);

  // 只留最近 BACKUP_KEEP 份：文件名里是 ISO 时间戳，字典序即时间序
  const dir = dirname(dest);
  const prefix = `${basename(abs)}.`;
  const older = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
    .toSorted();
  for (const name of older.slice(0, Math.max(0, older.length - BACKUP_KEEP))) {
    rmSync(join(dir, name), { force: true });
  }

  return toPosix(relative(workspaceRoot, dest));
}

/**
 * 动手之前留一份，返回要贴进工具结果的那句话（不含换行）。
 *
 * 两条路，按有没有这一轮的标识分：
 * - 有 runId + 快照入口 → 走这一轮的文件历史（`.backup/<runId>/`），撤销能按轮回放；
 * - 没有（老调用方、单测、越界写入）→ 上层继续用按时间戳的旧备份。
 *   **老数据不能因为没 runId 就失去备份**，所以这里返回 null 而不是"记一条空的"。
 *
 * 越界写入（full 档 + 用户批准）不记快照：撤销只回放工作区里的文件，
 * 引擎对工作区外的路径是硬拒绝的，调用方不该拿它去试。
 */
function snapshotBefore(ctx: ToolContext, abs: string): { note: string } | null {
  if (ctx.runId === undefined || ctx.fileSnapshots === undefined) return null;
  if (!isInside(ctx.workspaceRoot, abs)) return null;
  return ctx.fileSnapshots.track(abs, ctx.runId);
}

/** 工具结果里那一行备份说明。没有要说的话就是空串 */
function noteLine(note: string): string {
  return note === "" ? "" : `\n${note}`;
}

/**
 * 备份说明那一整行：走快照时用引擎给的那句话，否则用旧的时间戳备份路径。
 *
 * 两条路合并成一句，是因为它们对用户是同一件事——"原内容还能找回来"。
 * 两处各写一遍三元表达式，早晚出现一份说"已备份"另一份什么都不说。
 */
function backupNoteOf(snapshot: { note: string } | null, legacy: string | null): string {
  if (snapshot !== null) return noteLine(snapshot.note);
  return legacy === null ? "" : `\n原内容已备份到 ${legacy}`;
}

/**
 * 行级变化量（近似）。
 *
 * 剥掉公共前缀与公共后缀后，中间部分整体算作"换了一批行"。
 * 单点修改很准；多段分散修改会高估。**不追求精确**——它的用途是让用户和模型
 * 一眼看出"这是小改还是大改"，不是生成 patch。
 */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  // 以换行结尾的文件 split 会多出一个空串，那不是"多了一行"
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function countLineChange(before: string, after: string): { added: number; removed: number } {
  const a = splitLines(before);
  const b = splitLines(after);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  return { added: Math.max(0, endB - start + 1), removed: Math.max(0, endA - start + 1) };
}

/**
 * 递归删除绝不能吞掉的目录。
 *
 * .git/.ssh/.gnupg 由 hitsDenyDir 兜底，这里补上云凭据和密钥目录：
 * 删一个 build 目录不该顺手把仓库历史、SSH key、AWS 凭据一起带走。
 */
const UNTOUCHABLE_DIRS = new Set([".git", ".ssh", ".gnupg", ".aws", ".docker", ".kube", "secret", "secrets"]);

/**
 * 数条目，同时找出目录树里不能删的目录。
 *
 * 原来是纯计数；递归删除前的安全检查必须和计数共用同一次遍历，
 * 否则几十万文件的目录要被完整扫两遍。命中禁读目录立即返回，计数只是附带信息。
 */
function inspectDir(dir: string): { count: number; blocked: string | null } {
  let count = 0;
  const stack: Array<{ path: string; depth: number }> = [{ path: dir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || current.depth > 12) continue;
    let entries;
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch {
      // 读不了的子目录删的时候也会报错；这里先跳过，交给 rmSync 给出真实原因
      continue;
    }
    for (const entry of entries) {
      count = Math.min(count + 1, MAX_COUNT_ENTRIES);
      if (!entry.isDirectory()) continue;
      const full = join(current.path, entry.name);
      if (hitsDenyDir(full) || UNTOUCHABLE_DIRS.has(entry.name.toLowerCase())) {
        return { count, blocked: full };
      }
      if (count < MAX_COUNT_ENTRIES) stack.push({ path: full, depth: current.depth + 1 });
    }
  }
  return { count, blocked: null };
}

/** 本次调用是否获准越过工作区：档位必须是 full，且宿主带上了审批标记。 */
function mayWriteOutside(ctx: { tier: string; outsideApproved?: boolean }): boolean {
  return ctx.tier === "full" && ctx.outsideApproved === true;
}

// ── write_file ────────────────────────────────────────────────

/** 单次写入的硬上限。模型偶发失控会往一个参数里塞几 MB，内存和磁盘都不该为它兜底。 */
const MAX_CONTENT_CHARS = 1_000_000;

const WriteFileInput = z.object({
  path: z.string().min(1).max(1_000).describe("要写入的文件路径，相对工作区"),
  content: z
    .string()
    .max(MAX_CONTENT_CHARS)
    .describe("完整文件内容。会覆盖原文件，改动前会自动备份"),
});

export const writeFileTool: ToolDefinition<z.infer<typeof WriteFileInput>> = {
  name: "write_file",
  description:
    "把完整内容写进一个文件（不存在就新建，存在就覆盖）。新建文件、生成脚本、写配置文件时用它；只改文件里的一小段请用 edit_file，那样不会误删别的内容。",
  inputSchema: WriteFileInput,
  capabilities: ["fs.write"],
  groups: ["write"],
  minTier: "workspace",
  timeoutMs: 20_000,
  outputBudgetChars: 2_000,
  async execute(input, ctx): Promise<ToolResult> {
    const abs = assertWritable(ctx.workspaceRoot, input.path, mayWriteOutside(ctx));
    const dir = dirname(abs);
    if (!existsSync(dir)) {
      // 不自动建目录：模型写错路径时（比如少了一层）建出一堆空目录比报错更糟
      throw new ToolError("NOT_FOUND", `目录不存在：${toPosix(relative(ctx.workspaceRoot, dir)) || "."}。先用 list_dir 看看结构，或换一个已有目录。`);
    }

    const existed = isFile(abs);
    const before = existed ? readFileSync(abs, "utf8") : "";
    // 新建的文件也要记（kind = absent）：撤销靠它把这一轮新建的东西删掉
    const snapshot = snapshotBefore(ctx, abs);
    const legacy = snapshot === null && existed ? backupExisting(ctx.workspaceRoot, abs) : null;
    atomicWrite(abs, input.content);

    const { added, removed } = countLineChange(before, input.content);
    const rel = toPosix(relative(ctx.workspaceRoot, abs));
    const verb = existed ? "已覆盖" : "已创建";
    const backupNote = backupNoteOf(snapshot, legacy);
    return {
      content: `${verb} ${rel}（+${added} −${removed} 行）${backupNote}`,
      meta: { filesChanged: [abs], totalChars: input.content.length },
    };
  },
};

// ── edit_file ─────────────────────────────────────────────────

const EditFileInput = z.object({
  path: z.string().min(1).max(1_000).describe("要修改的文件路径，相对工作区"),
  old_string: z
    .string()
    .min(1)
    .max(MAX_CONTENT_CHARS)
    .describe("要被替换掉的原文本，必须与文件内容逐字符一致（含缩进）"),
  new_string: z
    .string()
    .max(MAX_CONTENT_CHARS)
    .describe("替换成的新文本；传空字符串表示删除这段"),
});

export const editFileTool: ToolDefinition<z.infer<typeof EditFileInput>> = {
  name: "edit_file",
  description:
    "把文件里某一段精确替换成另一段。改一两个函数、调整几行配置时用它——比 write_file 安全，因为不碰这段之外的任何内容。",
  inputSchema: EditFileInput,
  capabilities: ["fs.write"],
  groups: ["write"],
  minTier: "workspace",
  timeoutMs: 20_000,
  outputBudgetChars: 2_000,
  async execute(input, ctx): Promise<ToolResult> {
    const abs = assertWritable(ctx.workspaceRoot, input.path, mayWriteOutside(ctx));
    if (!existsSync(abs)) throw new ToolError("NOT_FOUND", `找不到这个文件：${input.path}`);
    if (!isFile(abs)) throw new ToolError("BAD_ARGS", `这不是文件：${input.path}`);

    const before = readFileSync(abs, "utf8");
    const occurrences = before.split(input.old_string).length - 1;
    if (occurrences === 0) {
      throw new ToolError(
        "BAD_ARGS",
        "文件里找不到这段原文。先用 read_file 看一眼真实内容——缩进、空行、换行符都要一致。",
      );
    }
    if (occurrences > 1) {
      // 不猜：改错一处可能比不改正糟。让模型自己补上下文再试
      throw new ToolError(
        "BAD_ARGS",
        `这段原文在文件里出现了 ${occurrences} 次，无法确定改哪一处。加上前后几行让它唯一。`,
      );
    }

    // 用回调而不是字符串模板：new_string 里的 $&、$$ 不能被当成正则替换语法
    const after = before.replace(input.old_string, () => input.new_string);
    const snapshot = snapshotBefore(ctx, abs);
    const legacy = snapshot === null ? backupExisting(ctx.workspaceRoot, abs) : null;
    atomicWrite(abs, after);

    const { added, removed } = countLineChange(before, after);
    const rel = toPosix(relative(ctx.workspaceRoot, abs));
    const backupNote = backupNoteOf(snapshot, legacy);
    return {
      content: `已修改 ${rel}（+${added} −${removed} 行）${backupNote}`,
      meta: { filesChanged: [abs] },
    };
  },
};

// ── delete_path ───────────────────────────────────────────────

const DeletePathInput = z.object({
  path: z.string().min(1).describe("要删除的文件或目录，相对工作区"),
  recursive: z.boolean().optional().describe("删目录时要设为 true（会连同里面所有东西一起删）"),
});

export const deletePathTool: ToolDefinition<z.infer<typeof DeletePathInput>> = {
  name: "delete_path",
  description:
    "删除一个文件或目录。它会先请用户确认，所以只在确实需要删除时调用——想清空文件内容请用 write_file 写空内容。",
  inputSchema: DeletePathInput,
  capabilities: ["fs.write"],
  groups: ["write"],
  minTier: "workspace",
  timeoutMs: 30_000,
  outputBudgetChars: 500,
  async execute(input, ctx): Promise<ToolResult> {
    const abs = assertWritable(ctx.workspaceRoot, input.path, mayWriteOutside(ctx));
    // path="." 解析出来就是工作区根；".." 这类上级目录更不能删——rmSync 会把整个工作区连 .git 一起带走
    if (isInside(abs, ctx.workspaceRoot)) {
      throw new ToolError("PATH_DENIED", "不能删除工作区根目录或它的上级目录。请指定一个具体的子目录。");
    }
    if (UNTOUCHABLE_DIRS.has(basename(abs).toLowerCase())) {
      throw new ToolError("PATH_DENIED", `这个目录不能直接删除：${input.path}。请先确认里面没有需要保留的凭据或版本历史。`);
    }
    if (!existsSync(abs)) throw new ToolError("NOT_FOUND", `要删的东西不存在：${input.path}`);

    const rel = toPosix(relative(ctx.workspaceRoot, abs));
    // 删之前也记：普通文件留快照就能撤销回来；目录记成 unsupported（撤销不会恢复它，
    // 工具结果里会如实说），删目录本身不可逆，绝不能假装它能撤销
    const snapshot = snapshotBefore(ctx, abs);
    const deleteNote = snapshot === null ? "" : noteLine(snapshot.note);
    const stat = statSync(abs);
    if (!stat.isDirectory()) {
      rmSync(abs, { force: false });
      return { content: `已删除 ${rel}${deleteNote}`, meta: { filesChanged: [abs] } };
    }

    const { count, blocked } = inspectDir(abs);
    if (blocked !== null) {
      const shown = toPosix(relative(ctx.workspaceRoot, blocked)) || blocked;
      throw new ToolError(
        "PATH_DENIED",
        `递归删除会连敏感目录一起删掉：${shown}。请先单独处理它，或把删除目标缩小到具体文件。`,
      );
    }
    if (input.recursive !== true) {
      const top = readdirSync(abs);
      if (top.length > 0) {
        throw new ToolError(
          "BAD_ARGS",
          `目录不是空的（${count} 项）。要整个删掉就把 recursive 设成 true——那会单独请用户确认。`,
        );
      }
    }
    rmSync(abs, { recursive: true, force: false });
    return {
      content: `已删除目录 ${rel}（共 ${count >= MAX_COUNT_ENTRIES ? "超过 " : ""}${count} 项）${deleteNote}`,
      meta: { filesChanged: [abs] },
    };
  },
};

export const WRITE_TOOLS: readonly ToolDefinition[] = [writeFileTool, editFileTool, deletePathTool];

/** 供 list_dir 之类需要跳过备份目录的地方复用 */
export const BACKUP_DIR_NAME = BACKUP_DIR;
