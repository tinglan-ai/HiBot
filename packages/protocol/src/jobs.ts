import { z } from "zod";

/**
 * 后台任务（run_command 超过 5 秒转后台后的那个 job）。
 *
 * 以前它只是一段文本："已转到后台 jobId=xxx"——用户看不见、也停不了。
 * 界面要能回答三件事：还在跑吗、跑了多久、现在能不能停。
 */
export const JobSummary = z.object({
  id: z.string(),
  command: z.string(),
  cwd: z.string(),
  startedAt: z.number().int(),
  status: z.enum(["running", "exited", "killed", "timedOut"]),
  exitCode: z.number().int().nullable(),
  /** 已产生的输出字符数（不是字节；界面按"有多少能看"展示） */
  outputChars: z.number().int(),
  /** 输出是否因为缓冲上限被截过 */
  truncated: z.boolean(),
});
export type JobSummary = z.infer<typeof JobSummary>;

export const JobOutput = z.object({
  snapshot: JobSummary,
  /** 从请求的 offset 开始的增量；空串表示暂时没有新输出 */
  chunk: z.string(),
  nextOffset: z.number().int(),
});
export type JobOutput = z.infer<typeof JobOutput>;

export const KillJobResult = z.object({ killed: z.boolean() });
export type KillJobResult = z.infer<typeof KillJobResult>;
