import { statSync } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { assertReadable, hitsDenyDir, looksLikeSecret } from "./sandbox.js";
import { truncateOutput } from "./truncate.js";
import { ToolError, type ToolDefinition, type ToolResult } from "./types.js";

const BINARY_SNIFF_BYTES = 8192;
const MAX_DEPTH = 12;
const MAX_SCAN_FILES = 20_000;
const MAX_LINE_CHARS = 200;
const DEFAULT_MAX_RESULTS = 100;
const MAX_RESULTS_CAP = 500;

/** 这些目录里基本不是要改的代码，扫进去只会把真结果冲掉。 */
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", ".backup", ".tmp", ".cache"]);

/** 正则元字符。逐个判定比手写转义类正则更不容易漏。 */
const REGEX_META = new Set(".*+?^${}()|[]\\");

const SearchFilesInput = z.object({
  pattern: z.string().min(1).optional().describe("文件名 glob，如 *.ts、src/**/*.ts；不含 / 时只比文件名"),
  content: z.string().min(1).optional().describe("内容正则，JS 语法；和 pattern 一起给表示名字与内容都要命中"),
  path: z.string().optional().describe("搜索根目录，默认工作区根"),
  caseSensitive: z.boolean().optional().describe("区分大小写，默认不区分"),
  maxResults: z.number().int().positive().max(MAX_RESULTS_CAP).optional().describe("最多返回多少条，默认 100，最多 500"),
});

/** 搜代码。只读，不需要审批。 */
export const searchFilesTool: ToolDefinition<z.infer<typeof SearchFilesInput>> = {
  name: "search_files",
  description:
    "在代码库里找东西：按文件名找，或按内容正则找。不知道某个东西在哪个文件里、要找某个定义/调用点/某段文本时用它；只想看目录结构用 list_dir。",
  inputSchema: SearchFilesInput,
  capabilities: ["fs.read", "fs.list"],
  groups: ["search"],
  minTier: "readonly",
  timeoutMs: 20_000,
  outputBudgetChars: 24_000,
  async execute(input, ctx): Promise<ToolResult> {
    // 模型有时按 Windows 习惯写反斜杠；统一成 / 之后，路径判断和匹配口径才只有一套
    const pattern = input.pattern?.replaceAll("\\", "/");
    const content = input.content;
    if (pattern === undefined && content === undefined) {
      throw new ToolError("BAD_ARGS", "pattern 和 content 至少给一个");
    }

    const budget = this.outputBudgetChars;
    const maxResults = input.maxResults ?? DEFAULT_MAX_RESULTS;
    const flags = (input.caseSensitive ?? false) ? "" : "i";
    const nameRe = pattern === undefined ? undefined : globToRegExp(pattern, flags);
    const contentRe = content === undefined ? undefined : compileRegExp(content, flags);
    // 带 / 的 pattern 比相对路径，否则只比文件名：两种写法都常见，按书写形式区分最直观
    const matchPath = pattern !== undefined && pattern.includes("/");

    const rawRoot = input.path ?? ".";
    const root = assertReadable(ctx.workspaceRoot, rawRoot, ctx.tier === "full" && ctx.outsideApproved === true);
    if (!isDir(root)) throw new ToolError("NOT_FOUND", `找不到这个目录：${rawRoot}`);

    const hits: string[] = [];
    let scanned = 0;
    let depthCapped = false;
    let filesCapped = false;

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (hits.length >= maxResults || filesCapped) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        // 目录读不了（权限、正在被删）就跳过：搜索是尽力而为，不该因为一个坏目录整体失败
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (hits.length >= maxResults || filesCapped) return;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name.toLowerCase()) || hitsDenyDir(full)) continue;
          if (depth >= MAX_DEPTH) {
            depthCapped = true;
            continue;
          }
          await walk(full, depth + 1);
          continue;
        }
        // 符号链接既不进也不跟，避免绕出去和绕成环
        if (!entry.isFile()) continue;
        // 密钥文件直接不看：search 的输出没有 read_file 那道逐次审批，正文漏给模型就收不回来了
        if (looksLikeSecret(full)) continue;
        if (scanned >= MAX_SCAN_FILES) {
          filesCapped = true;
          return;
        }
        scanned += 1;

        const rel = toPosixPath(relative(ctx.workspaceRoot, full));
        if (nameRe !== undefined && !nameRe.test(matchPath ? rel : entry.name)) continue;

        if (contentRe === undefined) {
          if (!(await isBinaryFile(full))) hits.push(rel);
          continue;
        }

        let buf: Buffer;
        try {
          buf = await readFile(full);
        } catch {
          continue;
        }
        if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < maxResults; i += 1) {
          const line = lines[i] ?? "";
          if (!contentRe.test(line)) continue;
          hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, MAX_LINE_CHARS)}`);
        }
      }
    };

    await walk(root, 1);

    const body = hits.length === 0 ? `（没找到匹配：扫了 ${scanned} 个文件）` : hits.join("\n");
    const t = truncateOutput(body, budget);
    const notes: string[] = [];
    if (hits.length >= maxResults) notes.push(`命中已达上限 ${maxResults} 条，可能还有更多`);
    if (depthCapped) notes.push(`目录深度超过 ${MAX_DEPTH} 层，更深的没扫`);
    if (filesCapped) notes.push(`扫到 ${MAX_SCAN_FILES} 个文件就停了，后面的没扫`);

    return {
      // 上限说明放在截断之后：不然它会被截断吃掉，模型就不知道结果不全
      content: notes.length === 0 ? t.content : `${t.content}\n\n（${notes.join("；")}）`,
      truncated: t.truncated || depthCapped || filesCapped || hits.length >= maxResults,
      meta: { totalChars: t.totalChars },
    };
  },
};

/** glob 转锚定正则。只支持 * ? **：够覆盖"找某类文件"，语义越简单模型越猜得准。 */
function globToRegExp(glob: string, flags: string): RegExp {
  let src = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob.charAt(i);
    if (ch === "*" && glob.charAt(i + 1) === "*") {
      if (glob.charAt(i + 2) === "/") {
        // **/ 允许一个目录都不跨，否则 src/**/*.ts 会漏掉 src/a.ts
        src += "(?:.*/)?";
        i += 2;
      } else {
        src += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      src += "[^/]*";
    } else if (ch === "?") {
      src += "[^/]";
    } else {
      src += REGEX_META.has(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`^${src}$`, flags);
}

/** 正则非法要变成可读的中文错误：SyntaxError 冒到模型面前，它只会看到一串英文。 */
function compileRegExp(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new ToolError("BAD_ARGS", `正则写法有问题：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 输出里的路径一律用 /：Windows 的反斜杠会让模型把路径抄错。 */
function toPosixPath(p: string): string {
  return p.split(sep).join("/");
}

/** 目录不存在时给可读的 NOT_FOUND，而不是把 readdir 的英文 ENOENT 漏出去。 */
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 前 8KB 有 NUL 就算二进制：只搜文件名时也要跳过，免得把 .png 当结果交出去。 */
async function isBinaryFile(file: string): Promise<boolean> {
  try {
    const handle = await open(file, "r");
    try {
      const head = Buffer.alloc(BINARY_SNIFF_BYTES);
      const { bytesRead } = await handle.read(head, 0, BINARY_SNIFF_BYTES, 0);
      return head.subarray(0, bytesRead).includes(0);
    } finally {
      await handle.close();
    }
  } catch {
    // 读不了也当不可用跳过：单个文件的权限问题不该让整次搜索失败
    return true;
  }
}
