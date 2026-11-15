import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 桌面端应用根目录（electron-vite 产物）。所有 spec 都从这里启动 */
export const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * Electron 的启动参数。
 *
 * 必须显式给 `--user-data-dir`：不给的话所有 Electron 实例共用默认的 Chromium 缓存目录，
 * 两个 spec（或两个并行跑的 worktree）同时启动就会抢同一个 disk cache，
 * 报 `Unable to move the cache: 拒绝访问` 或启动直接 ECONNRESET。
 * 这是实测过的：同一套用例单跑全绿、并行跑随机红，失败点还不在被测功能上。
 *
 * HIBOT_HOME 管宿主数据（库、日志、密钥），user-data-dir 管 Chromium 自己的缓存，
 * 两者必须各自独立，不能共用一个目录。
 */
export function electronArgs(home: string): string[] {
  return [appRoot, `--user-data-dir=${join(home, "electron-user-data")}`];
}
