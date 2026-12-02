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

/**
 * 一步 = 这一轮里的一次工具调用（HIB-068 后半截）。
 *
 * 判据只取已经发生的事实：工具名、一句人话标签、结局 ok/error/denied、耗时。
 * 宿主不猜"这一步属于哪个多步骤任务"——那需要读心，而读错一次就会把两条不相干的
 * 命令串成一条假时间线。
 */
export const TaskStepStatus = z.enum(["ok", "error", "denied"]);
export type TaskStepStatus = z.infer<typeof TaskStepStatus>;

export const TaskStep = z.object({
  id: z.string(),
  taskId: z.string(),
  /** 同一任务内从 1 递增，就是发生顺序 */
  seq: z.number().int(),
  /** 这一轮落账的 assistant 消息；历史数据可能没有 */
  messageId: z.string().nullable(),
  toolName: z.string(),
  /** 一句人话（「写文件 · notes/todo.md」），界面直接显示 */
  label: z.string(),
  status: TaskStepStatus,
  startedAt: z.number().int(),
  finishedAt: z.number().int(),
  /** 工具卡上那句结果摘要（「退出码 1」），悬停才看得到 */
  note: z.string().nullable(),
  /**
   * 这一步属于哪一轮（B0）。任务详情靠它反查"这条任务改过哪些文件"，
   * 从而给「撤销这个任务的所有改动」。0028 之前的历史步骤为 null。
   */
  runId: z.string().nullable().optional(),
});
export type TaskStep = z.infer<typeof TaskStep>;

/**
 * 产物 = 这一轮 write_file / edit_file 成功写下的文件。
 *
 * run_command 不产生产物：命令到底碰了哪些文件我们并不知道，编一个出来就是在骗人。
 */
export const TaskArtifact = z.object({
  id: z.string(),
  taskId: z.string(),
  /** 绝对路径：界面点一下就把这个字符串复制走，不做跳转、不打开文件 */
  path: z.string(),
  /** 写入那一刻的大小。之后文件可能又被改过，这个数只说明"这一步产出了多大" */
  bytes: z.number().int(),
  createdAt: z.number().int(),
  messageId: z.string().nullable(),
  expiresAt: z.number().int().nullable(),
  retained: z.boolean(),
  deletedAt: z.number().int().nullable(),
});
export type TaskArtifact = z.infer<typeof TaskArtifact>;

/**
 * GET /v1/tasks/:id/steps 的响应。
 *
 * 步骤与产物一次给全：界面上它们是同时出现的两块，分两次请求只是多一次往返。
 * 进行中的任务照常返回（此刻可能只有几步）：空数组不是错误，用户正在看它跑。
 */
export const TaskSteps = z.object({
  steps: TaskStep.array(),
  artifacts: TaskArtifact.array(),
});
export type TaskSteps = z.infer<typeof TaskSteps>;

/**
 * 续跑上限与到顶后的那句提示搬到了 ./pure.ts（那里不引 zod，渲染器从子路径拿）；
 * re-export 保持宿主侧 import 路径不变。
 */
export { MAX_TASK_RESUMES, TASK_RESUME_LIMIT_DETAIL } from "./pure.js";
