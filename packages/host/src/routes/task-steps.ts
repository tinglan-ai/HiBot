import { Hono } from "hono";
import { API_PREFIX, TaskSteps, makeProblem } from "@hibot/protocol";
import type { TasksRepo } from "../ports.js";

/**
 * 任务的步骤与产物（HIB-068 后半截）。
 *
 * 只读接口：数据是回合里"工具调用已经有结果"之后顺手登记的（见 turn.ts 的
 * recordToolStep），这里不产生任何写入。界面每 1.5 秒跟着输出一起拉一次，
 * 所以进行中的任务也必须照常返回——不返回的话，用户点开一条正在跑的任务
 * 会看到"这一轮没有调用工具"，而它明明刚跑完两步。
 */

/** 查不到时说人话：用户能做的是刷新，不是理解 404 */
const TASK_NOT_FOUND_DETAIL = "找不到这个任务。它可能已经被删除，或者链接里的 id 不对。";

export interface TaskStepsRouteDeps {
  tasks: TasksRepo;
}

export function createTaskStepsRoutes(deps: TaskStepsRouteDeps): Hono {
  const { tasks } = deps;
  const routes = new Hono();

  routes.get(`${API_PREFIX}/tasks/:id/steps`, (c) => {
    const id = c.req.param("id");
    // 先确认任务本身在不在：不判的话，删掉的任务会回一个"空步骤"的 200，
    // 界面就会说"这一轮没有调用工具"，而真相是这条任务根本不存在了。
    if (tasks.get(id) === undefined) {
      return c.json(makeProblem("NOT_FOUND", { detail: TASK_NOT_FOUND_DETAIL }), 404);
    }
    const { steps, artifacts } = tasks.listSteps(id);
    // 过一遍 zod：多存的列不上路，少了的字段立刻炸在宿主机上，而不是在界面上变成空白
    return c.json(TaskSteps.parse({ steps, artifacts }));
  });

  return routes;
}
