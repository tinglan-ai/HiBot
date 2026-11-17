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
  /**
   * 这条被中断的任务能不能**不经额外确认**直接重跑（M3 断点续跑）。
   *
   * 今天一律是 false：任务中心唯一的落账入口是 run_command，命令可能已经改过文件，
   * 重跑就是把那些改动再做一遍——界面据此显示"需你确认才重跑"，并把后果写在按钮旁。
   * 为什么不按命令内容判断"它看起来是否幂等"：幂等取决于命令、目录和当时的世界状态，
   * 启发式判错一次的代价是用户的文件被重复写过。
   *
   * 可选是为了不破坏历史 DTO 与测试夹具；宿主与界面自己造 DTO 时总是显式填。
   */
  resumable: z.boolean().optional(),
  /** 这条任务从哪条被中断的任务续出来（链上的父节点）。首跑为 null */
  resumedFrom: z.string().nullable().optional(),
  /** 这条任务所在链已经续跑过几次（0 = 没续过）。到上限后不再起新进程 */
  resumeCount: z.number().int().optional(),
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

/**
 * 同一条任务链最多续跑几次。
 *
 * 3 次是"值得再试一次"与"该停下来看原因"的交点：端口占用、锁文件、网络抖动，
 * 重试一两次就好；第三次还起不来，基本是命令或环境本身的问题，再点只是把同一个
 * 错误重放一遍。宿主与界面共用这一个数，别各写一个。
 */
export const MAX_TASK_RESUMES = 3;

/** 到上限后的统一说法：宿主 409 的 detail 与界面上的提示必须是同一句，不能各说各话 */
export const TASK_RESUME_LIMIT_DETAIL = `这条命令已经重试 ${MAX_TASK_RESUMES} 次，先看看到底哪里卡住了。`;

/**
 * 续跑请求体。
 *
 * confirm 是"用户已经看过后果"的证据：不可自动续跑的任务（今天就是全部命令任务）
 * 必须显式带 true，否则宿主回 409。少这一次确认，就等于把一条可能删过文件、
 * 推过分支的命令再重放一遍。
 */
export const ResumeTaskInput = z.object({
  confirm: z.boolean().optional(),
});
export type ResumeTaskInput = z.infer<typeof ResumeTaskInput>;

export const ResumeTaskResult = z.object({
  /** 新起来的那条（不是被续的那条）：输出、退出码、耗时都是新的 */
  task: TaskSummary,
});
export type ResumeTaskResult = z.infer<typeof ResumeTaskResult>;
