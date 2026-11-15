import { z } from "zod";

/**
 * 任务中心（HIB-066/067）。
 *
 * 和 /v1/jobs 的区别：jobs 是"这台机器上现在还有哪些进程"，
 * tasks 是"用户让 Bot 干过哪些后台活"。前者进程重启就没了，后者落库、跨重启。
 * 一个后台 job 对应一条 task_run；任务状态比 job 多一个 interrupted（宿主重启）。
 */
export const TaskStatus = z.enum(["running", "done", "failed", "killed", "interrupted"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TaskSummary = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string().nullable(),
  /** 发起任务的 Bot 名；Bot 被归档或历史数据没有作者时为 null，界面用兜底名 */
  agentName: z.string().nullable(),
  /** 后台 job id。旧 /v1/jobs 接口还认识它 */
  jobId: z.string(),
  /** 完整命令。列表显示首行，详情可复制全文 */
  command: z.string(),
  status: TaskStatus,
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  exitCode: z.number().int().nullable(),
  /** 已产生的输出字节数（UTF-8） */
  outputBytes: z.number().int(),
});
export type TaskSummary = z.infer<typeof TaskSummary>;

export const TaskList = z.object({ tasks: TaskSummary.array() });
export type TaskList = z.infer<typeof TaskList>;

export const TaskDetail = z.object({ task: TaskSummary });
export type TaskDetail = z.infer<typeof TaskDetail>;

export const TaskOutput = z.object({
  /** 从请求 offset 开始的增量；空串表示暂时没有新输出 */
  output: z.string(),
  nextOffset: z.number().int(),
  /** 任务是否已经结束。false 时界面可以继续按 offset 追 */
  finished: z.boolean(),
  /** 输出是否被 JobService 的缓冲上限截过 */
  truncated: z.boolean().optional(),
  /** 输出读不到时的原因（如宿主重启前的输出不再可读） */
  note: z.string().optional(),
});
export type TaskOutput = z.infer<typeof TaskOutput>;

export const StopTaskResult = z.object({ stopped: z.boolean() });
export type StopTaskResult = z.infer<typeof StopTaskResult>;
