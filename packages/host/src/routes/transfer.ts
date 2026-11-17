import { Hono } from "hono";

/**
 * 数据导出 / 导入与审计导出（M3「可靠」）。
 *
 * 本轮新建的接缝：挂载点已经在 buildApp 里，具体实现由导出这一支补在这个文件里。
 * 单独一个文件的理由：导出要读所有仓储，但不需要 buildApp 里那些回合级的闭包状态，
 * 混在 app.ts 里只会让它继续涨。
 */
export interface TransferRouteDeps {
  /** 数据目录：导出包要能落到用户能看到的地方 */
  dataDir: string;
  /** 应用版本，写进包元数据 */
  version: string;
}

export function createTransferRoutes(deps: TransferRouteDeps): Hono {
  const routes = new Hono();
  // 实现由导出支线补：GET /v1/export、POST /v1/import、GET /v1/audit.csv
  void deps;
  return routes;
}
