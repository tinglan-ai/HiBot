import { Hono } from "hono";
import {
  API_PREFIX,
  MAX_TASK_RESUMES,
  ResumeTaskInput,
  ResumeTaskResult,
  TASK_RESUME_LIMIT_DETAIL,
  makeProblem,
  type TaskSummary,
} from "@hibot/protocol";
import type { TaskRunRow } from "@hibot/store";
import type { JobService, JobSnapshot, PermissionTier } from "@hibot/tools";
import type { Logger } from "../logger.js";
import type { AgentsRepo, TasksRepo } from "../ports.js";

/**
 * 任务的「可续跑」分档，也就是协议字段 TaskSummary.resumable（M3 断点续跑）。
 *
 * 判据只有一条，而且是确定的：**是不是命令类任务**。今天任务中心唯一的落账入口是
 * run_command（见 turn.ts 的 recordBackgroundTask），而命令可能已经改过文件——
 * 重跑就是把那些改动再做一遍。所以一律是 false：界面显示「已中断 · 需你确认才重跑」，
 * 把后果写在按钮旁边，用户点了才起进程。
 *
 * 为什么不判断"这条命令看起来是否幂等"：幂等取决于命令内容、工作目录和当时的世界状态
 * （npm install 跑到一半、git push 已经推完），任何启发式都会在某些命令上判错，
 * 而判错的代价是用户的文件被重复写过。将来真有纯读取、可重放的后台任务，
 * 把那一类标成 true 即可——协议和界面都不用改。
 */
export const TASK_RESUMABLE: boolean = false;

/** 落账读不到任务时的说法：用户能做的是刷新，不是理解 404 */
const TASK_NOT_FOUND_DETAIL = "找不到这个任务，它可能已经被删掉了。刷新一下列表再试。";

/** 重跑前必须让用户看见的后果。宿主这边也要说一遍：不能只靠界面自觉 */
const CONFIRM_REQUIRED_DETAIL =
  "这条命令可能会把上次已经做出的改动再做一遍（重装依赖、重写文件都算）。确认要跑的话点「再跑一次」。";

export interface ResumeRouteDeps {
  tasks: TasksRepo;
  jobs: JobService;
  agents: AgentsRepo;
  /**
   * 续跑的命令在工作区根运行。
   *
   * 台账里没存 cwd（0012 只存了命令原文，job 快照随宿主重启一起没了），
   * 所以只能落在工作区根——和 run_command 在不传 cwd 时的默认值一致。
   * 命令里自带的 `cd sub && ...` 不受影响，因为它本来就是命令的一部分。
   */
  workspaceRoot: string;
  /**
   * 任务行 → DTO 的映射由 app.ts 注入。
   *
   * 续跑要回一条和列表里同形状的任务；在这里复制一份映射，两处迟早会长歪
   * （比如只给列表加了新字段，续跑返回的还是老形状）。
   */
  toTaskDto: (row: TaskRunRow, agentName: string | null, liveOutputBytes?: number) => TaskSummary;
  /**
   * 当前的全局权限档。给的是读取器而不是值。
   *
   * 档位现在能在设置里当场改（设置 → 权限），所以这个守卫必须在**点下按钮的那一刻**判：
   * 拿启动时的快照会让"刚把全局改成只读"的人照样保住一条起进程的路——
   * 而只读是宿主对用户的一句承诺，见下面的守卫。
   */
  tier: () => PermissionTier;
  logger: Logger;
}

/**
 * 续跑一条被宿主重启打断的任务。
 *
 * 语义：**用同一条命令重新起一个 job，但落一条新的任务记录**，新的那条
 * resumed_from 指回被中断的那条。覆盖旧记录等于把"第一次跑了多久、怎么死的"抹掉，
 * 而那正是用户复盘时要看的。
 *
 * 几条硬规矩：
 * - 只有 interrupted 能续。running 的不用续，终态的是它自己跑完的；
 * - 同一条被中断的任务只能续一次：再点一次会起第二个进程，等于重复副作用；
 * - 不可自动续跑的任务（今天就是全部命令任务）必须 body 带 confirm: true；
 * - 宿主不会自己起任何进程——必须有人点那一下。
 */
export function createResumeRoutes(deps: ResumeRouteDeps): Hono {
  const { tasks, jobs, agents, workspaceRoot, toTaskDto, tier: currentTier, logger } = deps;
  const routes = new Hono();

  routes.post(`${API_PREFIX}/tasks/:id/resume`, async (c) => {
    const row = tasks.get(c.req.param("id"));
    if (row === undefined) {
      return c.json(makeProblem("NOT_FOUND", { detail: TASK_NOT_FOUND_DETAIL }), 404);
    }

    if (row.status !== "interrupted") {
      return c.json(
        makeProblem("TASK_NOT_RESUMABLE", {
          detail:
            row.status === "running"
              ? "这条任务还在跑，不用续跑。"
              : "只有被宿主重启打断的任务能续跑；这条是自己跑完的，要重做请直接再发一条命令。",
        }),
        409,
      );
    }

    const chain = tasks.resumeChain(row.id);
    if (chain.some((r) => r.resumedFrom === row.id)) {
      // 已经续过一次：旧行仍是 interrupted（我们不改写历史结论），但它下面已经挂了一条新任务
      return c.json(
        makeProblem("TASK_NOT_RESUMABLE", {
          detail: "这条任务已经重新开始过了，看列表里最新那条就行。",
        }),
        409,
      );
    }

    if (row.resumeCount >= MAX_TASK_RESUMES) {
      return c.json(makeProblem("TASK_NOT_RESUMABLE", { detail: TASK_RESUME_LIMIT_DETAIL }), 409);
    }

    /**
     * 只读档下不起任何进程。
     *
     * 只读是宿主对用户的安全承诺："我不会动你的东西"。用户点一下续跑不等于撤掉这个承诺——
     * 那个按钮存在的意义是"接着把 Bot 没跑完的活跑完"，而只读档下这种活本来就不该有；
     * 中途切到只读的用户点到这里，应该被告知原因，而不是让一条命令悄悄跑起来。
     */
    if (currentTier() === "readonly") {
      return c.json(
        makeProblem("TASK_NOT_RESUMABLE", {
          detail: "现在是只读档，宿主不会执行命令。要续跑请先在设置里放宽权限。",
        }),
        409,
      );
    }

    // 历史脏数据里可能只剩空白：起一个什么都不做的 shell 没有任何意义
    if (row.command.trim() === "") {
      return c.json(
        makeProblem("TASK_NOT_RESUMABLE", {
          detail: "这条任务没记下命令原文，没法重跑。直接再发一条命令吧。",
        }),
        409,
      );
    }

    const parsed = ResumeTaskInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(
        makeProblem("VALIDATION_FAILED", { detail: "请求体只接受 { confirm: true } 这样的 JSON。" }),
        400,
      );
    }
    if (!TASK_RESUMABLE && parsed.data.confirm !== true) {
      return c.json(makeProblem("TASK_NOT_RESUMABLE", { detail: CONFIRM_REQUIRED_DETAIL }), 409);
    }

    /**
     * 起进程。超时交给 JobService 的默认上限：台账没存原来那条命令的超时，
     * 而"续跑一条过夜构建"给 60 秒默认值等于一定再失败一次。
     */
    let job: JobSnapshot;
    try {
      job = jobs.start({ command: row.command, cwd: workspaceRoot });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("任务续跑没能起进程", { taskId: row.id, detail });
      return c.json(makeProblem("INTERNAL", { detail: `没能重新起这条命令：${detail}` }), 500);
    }

    let next: TaskRunRow;
    try {
      next = tasks.markResumed(row.id, {
        sessionId: row.sessionId,
        agentId: row.agentId,
        jobId: job.id,
        command: row.command,
      });
    } catch (error) {
      // 台账落不下去就把刚起的进程杀掉：一条没人记账的后台命令，用户既看不见也停不掉
      jobs.kill(job.id);
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn("任务续跑落账失败，已停掉新进程", { taskId: row.id, jobId: job.id, detail });
      return c.json(
        makeProblem("INTERNAL", { detail: "命令重新起来了但没能记账，已经把它停掉。再试一次。" }),
        500,
      );
    }

    logger.info("任务已续跑", {
      taskId: row.id,
      newTaskId: next.id,
      jobId: job.id,
      resumeCount: next.resumeCount,
    });

    return c.json(
      ResumeTaskResult.parse({
        task: toTaskDto(
          next,
          next.agentId === null ? null : (agents.getAny(next.agentId)?.name ?? null),
          jobs.get(next.jobId)?.outputBytes,
        ),
      }),
    );
  });

  return routes;
}
