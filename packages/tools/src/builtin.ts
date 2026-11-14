import { spawn } from "node:child_process";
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
  minTier: "readonly",
  timeoutMs: 10_000,
  outputBudgetChars: 32_000,
  async execute(input, ctx): Promise<ToolResult> {
    const abs = assertReadable(ctx.workspaceRoot, input.path);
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

const MAX_CAPTURE_CHARS = 512_000;

export const runCommandTool: ToolDefinition<z.infer<typeof RunCommandInput>> = {
  name: "run_command",
  description: "在本机执行一条 shell 命令并拿到输出。用于构建、查看状态、跑脚本；删除或破坏性操作需要用户确认。",
  inputSchema: RunCommandInput,
  capabilities: ["proc.exec"],
  minTier: "workspace",
  timeoutMs: 600_000,
  outputBudgetChars: 24_000,
  async execute(input, ctx): Promise<ToolResult> {
    const cwd = resolveInWorkspace(ctx.workspaceRoot, input.cwd ?? ".");
    const budget = this.outputBudgetChars;
    const hardTimeout = this.timeoutMs;
    const timeoutMs = input.timeoutMs ?? 60_000;
    const startedAt = Date.now();

    return await new Promise<ToolResult>((resolve) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      let captured = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const child = spawn(input.command, {
        shell: true,
        cwd,
        windowsHide: true,
        // Windows 没有进程组，靠 taskkill /T 收子进程；其它平台用 detached 建新组
        detached: process.platform !== "win32",
      });

      const finish = (result: ToolResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(result);
      };

      const collect = (bucket: string[]) => (chunk: Buffer) => {
        if (captured >= MAX_CAPTURE_CHARS) return;
        const text = chunk.toString("utf8");
        captured += text.length;
        bucket.push(text);
      };

      child.stdout?.on("data", collect(stdout));
      child.stderr?.on("data", collect(stderr));

      const killTree = (): void => {
        if (child.pid === undefined) return;
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };

      timer = setTimeout(() => {
        killTree();
        const partial = renderOutput(stdout, stderr);
        finish({
          content: `${partial}\n\n（超时 ${timeoutMs}ms，已终止。输出可能不完整）`,
          isError: true,
          retryable: false,
          meta: { durationMs: Date.now() - startedAt },
        });
      }, Math.min(timeoutMs, hardTimeout));

      ctx.signal.addEventListener("abort", () => {
        killTree();
        finish({ content: "（已被用户中断）", isError: true, meta: { durationMs: Date.now() - startedAt } });
      });

      child.on("error", (err) => {
        finish({ content: `命令没跑起来：${err.message}`, isError: true, meta: { durationMs: Date.now() - startedAt } });
      });

      child.on("close", (code) => {
        const body = renderOutput(stdout, stderr);
        const t = truncateOutput(body, budget);
        finish({
          content: t.content === "" ? `（命令执行完毕，无输出，退出码 ${code ?? "null"}）` : t.content,
          isError: code !== 0,
          truncated: t.truncated,
          meta: { ...(code !== null ? { exitCode: code } : {}), durationMs: Date.now() - startedAt, totalChars: t.totalChars },
          retryable: code === null,
        });
      });
    });
  },
};

function renderOutput(stdout: string[], stderr: string[]): string {
  const out = stdout.join("");
  const err = stderr.join("");
  if (err === "") return out.trim();
  if (out === "") return err.trim();
  return `${out.trim()}\n\n[stderr]\n${err.trim()}`;
}

export const BUILTIN_TOOLS: readonly ToolDefinition[] = [readFileTool, listDirTool, runCommandTool];
