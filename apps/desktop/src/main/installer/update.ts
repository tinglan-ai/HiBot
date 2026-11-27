/**
 * 静默更新模式用到的两件小事：等旧进程退出、判断它还在不在。
 *
 * 为什么单独一个文件：这两件事没有任何 Electron 依赖，可以在 node 里单测。
 * 更新失败最常见的现场是"文件被占用"（EBUSY），根因都在这两步——没等够，或者 pid 认错了。
 */

/**
 * 进程还在不在。
 *
 * process.kill(pid, 0) 不发信号，只做存在性探测。Windows 上 pid 不存在时抛 ESRCH，
 * 存在但没权限时抛 EPERM——EPERM 说明**进程还在**，这一点很容易写反。
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface WaitResult {
  exited: boolean;
  waitedMs: number;
}

/**
 * 等一个进程退出。
 *
 * 轮询而不是事件：Windows 没有"进程退出"的通用通知，而这里等的正是**同一个可执行文件**
 * 的另一个实例——它退出前不会给我们发任何东西。
 *
 * stepMs 给 200ms：再密就是空转，再疏会让更新在用户眼里多黑屏半秒。
 */
export async function waitForProcessExit(
  pid: number,
  timeoutMs: number,
  stepMs = 200,
  now: () => number = Date.now,
): Promise<WaitResult> {
  const started = now();
  for (;;) {
    if (!isProcessAlive(pid)) return { exited: true, waitedMs: now() - started };
    if (now() - started >= timeoutMs) return { exited: false, waitedMs: now() - started };
    await new Promise<void>((resolve) => {
      setTimeout(resolve, stepMs);
    });
  }
}
