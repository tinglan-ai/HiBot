import type { TaskRunTerminalStatus } from "@hibot/store";
import type { JobSnapshot } from "@hibot/tools";
import type { TasksRepo } from "./ports.js";

/**
 * JobService 的终态 → 任务中心状态。
 *
 * 超时记为 failed：用户要的是"这条任务没成功"，而不是一个只有排障时才看得懂的
 * timedOut；killed 单独保留，因为那是用户主动止损，不是任务失败。
 */
export function terminalTaskStatus(job: JobSnapshot): TaskRunTerminalStatus {
  if (job.status === "exited") return job.exitCode === 0 ? "done" : "failed";
  if (job.status === "killed") return "killed";
  return "failed";
}

/** 把 job 的结局写进任务台账。只改 running → 终态，重复通知是幂等的。 */
export function recordSettledJob(tasks: TasksRepo, job: JobSnapshot): void {
  tasks.finishByJobId(job.id, terminalTaskStatus(job), {
    exitCode: job.exitCode,
    outputBytes: job.outputBytes,
  });
}
