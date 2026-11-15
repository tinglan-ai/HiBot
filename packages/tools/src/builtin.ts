import { statSync } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { assertReadable, isFile, resolveInWorkspace } from "./sandbox.js";
import { truncateOutput } from "./truncate.js";
import { ToolError, type ToolDefinition, type ToolResult } from "./types.js";

const MAX_BINARY_SNIFF_BYTES = 8192;

/** 读文件。只读，不需要审批。 */
const ReadFileInput = z.object({
  path: z.string().min(1).describe("文件路径，相对工作区或绝对路径"),
  offset: z.number().int().nonnegative().optional().describe("从第几行开始（0 起）"),
  limit: z.number().int().positive().max(5000).optional().describe("最多读多少行"),
});

export const readFileTool: ToolDefinition<z.infer<typeof ReadFileInput>> = {
  name: "read_file",
  description: "读一个文本文件的内容。需要知道某个文件里写了什么时用它；不确定路径先用 list_dir。",
  inputSchema: ReadFileInput,
  capabilities: ["fs.read"],
  groups: ["read"],
  minTier: "readonly",
  timeoutMs: 10_000,
  outputBudgetChars: 32_000,
  async execute(input, ctx): Promise<ToolResult> {
    const abs = assertReadable(ctx.workspaceRoot, input.path, ctx.tier === "full" && ctx.outsideApproved === true);
    if (!isFile(abs)) throw new ToolError("NOT_FOUND", `找不到这个文件：${input.path}`);

    const handle = await open(abs, "r");
    try {
      const head = Buffer.alloc(MAX_BINARY_SNIFF_BYTES);
      const { bytesRead } = await handle.read(head, 0, MAX_BINARY_SNIFF_BYTES, 0);
      if (head.subarray(0, bytesRead).includes(0)) {
        throw new ToolError("BAD_ARGS", `这是个二进制文件（${abs}），不是文本`);
      }
    } finally {
      await handle.close();
    }

    const raw = await readFile(abs, "utf8");
    const lines = raw.split(/\r?\n/);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 2000;
    const slice = lines.slice(offset, offset + limit);
    const numbered = slice.map((line, i) => `${offset + i + 1}\t${line}`).join("\n");

    const t = truncateOutput(numbered, this.outputBudgetChars);
    return {
      content: t.content,
      truncated: t.truncated,
      meta: { totalChars: t.totalChars, filesChanged: [] },
    };
  },
};

/** 列目录。只读，不需要审批。 */
const ListDirInput = z.object({
  path: z.string().optional().describe("目录路径，默认工作区根"),
  depth: z.number().int().min(1).max(4).optional().describe("递归深度，默认 2"),
});

const SKIP_DIRS = new Set([".git", "node_modules", ".cache", "dist", "out", ".tmp"]);
const MAX_ENTRIES = 500;

export const listDirTool: ToolDefinition<z.infer<typeof ListDirInput>> = {
  name: "list_dir",
  description: "列出一个目录下有哪些文件和子目录。不知道该看哪里时，先用它了解结构。",
  inputSchema: ListDirInput,
  capabilities: ["fs.list"],
  groups: ["read"],
  minTier: "readonly",
  timeoutMs: 10_000,
  outputBudgetChars: 16_000,
  async execute(input, ctx): Promise<ToolResult> {
    const budget = this.outputBudgetChars;
    const root = resolveInWorkspace(ctx.workspaceRoot, input.path ?? ".");
    if (!isDir(root)) throw new ToolError("NOT_FOUND", `找不到这个目录：${input.path ?? "."}`);

    const out: string[] = [];
    let clipped = false;

    async function walk(dir: string, depth: number): Promise<void> {
      if (out.length >= MAX_ENTRIES) {
        clipped = true;
        return;
      }
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (out.length >= MAX_ENTRIES) {
          clipped = true;
          return;
        }
        if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
        const full = join(dir, entry.name);
        const shown = relative(ctx.workspaceRoot, full).split(sep).join("/");
        out.push(entry.isDirectory() ? `${shown}/` : shown);
        if (entry.isDirectory() && depth > 1 && !SKIP_DIRS.has(entry.name)) {
          await walk(full, depth - 1);
        }
      }
    }

    await walk(root, input.depth ?? 2);
    const body = out.length === 0 ? "（空目录）" : out.join("\n");
    const t = truncateOutput(body, budget);
    return {
      content: clipped ? `${t.content}\n\n（已截断：超过 ${MAX_ENTRIES} 项）` : t.content,
      truncated: t.truncated || clipped,
      meta: { totalChars: t.totalChars },
    };
  },
};

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 执行命令。工作区档起步；危险命令由 decide() 拦。 */
const RunCommandInput = z.object({
  command: z.string().min(1).describe("要执行的 shell 命令"),
  cwd: z.string().optional().describe("工作目录，默认工作区根"),
  timeoutMs: z.number().int().positive().max(600_000).optional().describe("超时毫秒，默认 60s"),
});

/**
 * 5 秒窗口：绝大多数命令在这个时间内结束，同步返回的体验明显更好。
 * 低于 3 秒会把正常的安装/构建误转后台，高于 10 秒用户会明显觉得"卡住了不能插话"（《10-架构/04》§2.14）。
 */
const AUTO_BACKGROUND_MS = 5_000;
/** 轮询间隔：命令结束时多久能返回，取决于它 */
const JOB_POLL_MS = 40;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const runCommandTool: ToolDefinition<z.infer<typeof RunCommandInput>> = {
  name: "run_command",
  description:
    "在本机执行一条 shell 命令并拿到输出。用于构建、查看状态、跑脚本；删除或破坏性操作需要用户确认。跑超过 5 秒的命令会自动转到后台。",
  inputSchema: RunCommandInput,
  capabilities: ["proc.exec"],
  groups: ["exec"],
  minTier: "workspace",
  timeoutMs: 600_000,
  outputBudgetChars: 24_000,
  async execute(input, ctx): Promise<ToolResult> {
    const jobs = ctx.jobs;
    if (!jobs) throw new ToolError("BAD_ARGS", "宿主没有提供后台命令服务，无法执行命令");

    const cwd = resolveInWorkspace(ctx.workspaceRoot, input.cwd ?? ".");
    const timeoutMs = Math.min(input.timeoutMs ?? 60_000, this.timeoutMs);
    const startedAt = Date.now();
    const job = jobs.start({ command: input.command, cwd, timeoutMs });

    let snapshot = job;
    while (Date.now() - startedAt < AUTO_BACKGROUND_MS) {
      await delay(JOB_POLL_MS);
      if (ctx.signal.aborted) {
        jobs.kill(job.id);
        return { content: "（已被用户中断）", isError: true, meta: { durationMs: Date.now() - startedAt } };
      }
      snapshot = jobs.get(job.id) ?? snapshot;
      if (snapshot.status !== "running") break;
    }
    snapshot = jobs.get(job.id) ?? snapshot;

    // 还在跑就交给调用方：回合不能为一个不知道要跑多久的命令停住
    if (snapshot.status === "running") {
      return {
        content:
          `命令 5 秒内没跑完，已转到后台（jobId=${job.id}）。\n` +
          "用 read_process_output 读输出（带上次返回的 nextOffset 继续往后读）；不需要结果了就用 kill_process 停掉。",
        // 结构化 jobId 是宿主落 task_runs 的依据；content 里的同一串只给模型看
        meta: { durationMs: Date.now() - startedAt, jobId: job.id },
      };
    }

    const read = jobs.read(job.id, 0);
    const raw = (read?.chunk ?? "").trim();
    const body = raw === "" ? `（命令执行完毕，无输出，退出码 ${snapshot.exitCode ?? "null"}）` : raw;
    const t = truncateOutput(body, this.outputBudgetChars);

    const timedOut = snapshot.status === "timedOut";
    const killed = snapshot.status === "killed";
    const failed = snapshot.exitCode !== null && snapshot.exitCode !== 0;
    const note = timedOut
      ? `\n\n（超时 ${timeoutMs}ms，已终止。输出可能不完整）`
      : killed
        ? "\n\n（已被停止）"
        : "";

    return {
      content: `${t.content}${note}`,
      isError: timedOut || killed || failed,
      truncated: t.truncated,
      retryable: false,
      meta: {
        ...(snapshot.exitCode !== null ? { exitCode: snapshot.exitCode } : {}),
        durationMs: Date.now() - startedAt,
        totalChars: t.totalChars,
      },
    };
  },
};

export const BUILTIN_TOOLS: readonly ToolDefinition[] = [readFileTool, listDirTool, runCommandTool];
