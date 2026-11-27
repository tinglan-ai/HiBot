import { Hono } from "hono";
import { API_PREFIX, RunPreview, RunRevertResult, makeProblem } from "@hibot/protocol";
import type { FileHistory } from "../file-history.js";

/**
 * 「撤销这一轮」的两个接口（B0 文件历史）。
 *
 * 分成"读清单"和"回放"两步，是因为撤销会真的改磁盘上的文件：用户在确认框里
 * 必须先看到"要恢复哪些、要删哪些、有几个撤不回来"，点头之后才允许发那一下。
 * 把清单塞进撤销的响应里就晚了——那时文件已经改回去了。
 */

export interface RunRoutesDeps {
  fileHistory: FileHistory;
  /** 工作区根：撤销只回放这个边界内的路径（引擎里还有一道校验，这里只是传参） */
  workspaceRoot: string;
}

/**
 * 没有记录时回 404 而不是空清单。
 *
 * 空清单会让界面画出一句"这一轮没有改动"，而真相是这个 run 压根不在文件历史里
 * （B0 之前的老数据，或者这一轮只读了文件）。两者的区别对用户不重要，对
 * "该不该给按钮"很重要——所以界面上那道闸在别处（工具卡上的 revertable）。
 */
function noRun(): ReturnType<typeof makeProblem> {
  return makeProblem("NOT_FOUND", { detail: "这一轮没有可撤销的文件改动。" });
}

export function createRunRoutes(deps: RunRoutesDeps): Hono {
  const { fileHistory, workspaceRoot } = deps;
  const routes = new Hono();

  routes.get(`${API_PREFIX}/runs/:id`, (c) => {
    const runId = c.req.param("id");
    if (!fileHistory.hasRun(runId)) return c.json(noRun(), 404);
    return c.json(RunPreview.parse(fileHistory.preview(runId)));
  });

  /**
   * 回放这一轮。
   *
   * 撤销本身也可撤销：引擎会先把这批文件的**当前内容**记进一个新的 run，再把老的回放，
   * 返回值里的 undoRunId 就是那个新 run。用户误点一次还能再点一次回来。
   */
  routes.post(`${API_PREFIX}/runs/:id/revert`, (c) => {
    const runId = c.req.param("id");
    if (!fileHistory.hasRun(runId)) return c.json(noRun(), 404);
    return c.json(RunRevertResult.parse(fileHistory.revertRun(runId, workspaceRoot)));
  });

  return routes;
}
