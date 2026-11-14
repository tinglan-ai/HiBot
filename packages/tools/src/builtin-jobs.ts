import { z } from "zod";
import { truncateOutput } from "./truncate.js";
import { ToolError, type ToolDefinition, type ToolResult } from "./types.js";

/**
 * 后台命令的读取与停止（《10-架构/04》§2.4）。
 *
 * 这两个工具存在的唯一理由：run_command 5 秒后会把长命令转后台，
 * 转之后模型必须还有办法看输出、有办法止损。
 */

const ReadProcessOutputInput = z.object({
  jobId: z.string().min(1).describe("run_command 返回的后台任务 id"),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("从第几个字符开始读。第一次不传，之后用上次返回的 nextOffset 往后读"),
});

export const readProcessOutputTool: ToolDefinition<z.infer<typeof ReadProcessOutputInput>> = {
  name: "read_process_output",
  description:
    "读一个后台命令的新输出。run_command 转后台后用它跟进；传上次返回的 nextOffset 就只拿到新增的部分。",
  inputSchema: ReadProcessOutputInput,
  capabilities: ["proc.exec"],
  groups: ["jobs"],
  minTier: "readonly",
  timeoutMs: 5_000,
  outputBudgetChars: 16_000,
  async execute(input, ctx): Promise<ToolResult> {
    const jobs = ctx.jobs;
    if (!jobs) throw new ToolError("BAD_ARGS", "宿主没有提供后台命令服务");

    const read = jobs.read(input.jobId, input.offset ?? 0);
    if (read === null) throw new ToolError("NOT_FOUND", `找不到这个后台任务：${input.jobId}`);

    const { snapshot } = read;
    const status =
      snapshot.status === "running"
        ? "仍在运行"
        : snapshot.status === "timedOut"
          ? "已超时终止"
          : snapshot.status === "killed"
            ? "已被停止"
            : `已结束（退出码 ${snapshot.exitCode ?? "unknown"}）`;

    // 必须在这里截断：jobs 的缓冲上限是 25.6 万字符，一次 read(offset=0)
    // 就能把整个缓冲塞进上下文、消息表和下一轮请求。声明了 outputBudgetChars 不算数，
    // 执行器不会替每个工具自动应用它。
    const t = truncateOutput(
      read.chunk === "" ? "（这段时间没有新输出）" : read.chunk,
      this.outputBudgetChars,
    );
    const tail = snapshot.status === "running" ? `\n\n[仍有可能继续输出。下次带 offset=${read.nextOffset} 继续读]` : "";
    return {
      content: `[${status}]\n${t.content}${tail}`,
      isError: snapshot.status === "timedOut",
      meta: { totalChars: snapshot.outputChars },
      truncated: t.truncated,
    };
  },
};

const KillProcessInput = z.object({
  jobId: z.string().min(1).describe("要停止的后台任务 id"),
});

export const killProcessTool: ToolDefinition<z.infer<typeof KillProcessInput>> = {
  name: "kill_process",
  description: "停掉一个后台命令（连同它的子进程）。命令跑飞了、或者你不需要结果了的时候用它。",
  inputSchema: KillProcessInput,
  capabilities: ["proc.exec"],
  groups: ["jobs"],
  minTier: "workspace",
  timeoutMs: 10_000,
  outputBudgetChars: 500,
  async execute(input, ctx): Promise<ToolResult> {
    const jobs = ctx.jobs;
    if (!jobs) throw new ToolError("BAD_ARGS", "宿主没有提供后台命令服务");

    const existing = jobs.get(input.jobId);
    if (existing === null) throw new ToolError("NOT_FOUND", `找不到这个后台任务：${input.jobId}`);
    if (existing.status !== "running") {
      return { content: `这个任务已经不在运行了（${existing.status}），不需要停。` };
    }
    jobs.kill(input.jobId);
    return { content: `已停止后台任务 ${input.jobId}（连同子进程）` };
  },
};

export const JOB_TOOLS: readonly ToolDefinition[] = [readProcessOutputTool, killProcessTool];
