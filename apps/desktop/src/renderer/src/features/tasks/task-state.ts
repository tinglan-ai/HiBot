import type { TaskStatus, TaskSummary } from "@hibot/protocol";

/**
 * 任务面板的纯函数层。
 *
 * 组件不该自己算"哪些算进行中、耗时怎么读"：这些规则要被单测钉住，
 * 而 React 组件测试需要一整套依赖；把规则抽出来，测试只测规则本身。
 */

export interface TaskGroups {
  active: TaskSummary[];
  done: TaskSummary[];
}

/** 按状态分组。顺序沿用服务端给的倒序，不做二次排序。 */
export function groupTasks(tasks: readonly TaskSummary[]): TaskGroups {
  return {
    active: tasks.filter((task) => task.status === "running"),
    done: tasks.filter((task) => task.status !== "running"),
  };
}

/** 状态文案。interrupted 单独说清楚，别让"失败"背锅——那是宿主被关掉了。 */
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  running: "运行中",
  done: "已完成",
  failed: "失败",
  killed: "已停止",
  interrupted: "已中断",
};

/** 列表里只显示命令首行：多行脚本把整张卡片撑爆，完整命令在详情里复制。 */
export function commandHead(command: string): string {
  const first = command.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  return first.trim();
}

/**
 * 耗时文案。
 *
 * 进行中的任务没有 finishedAt，用当前时间算"已经跑了多久"；
 * 结束的任务算固定耗时。<1 秒说"不到 1 秒"——"0 秒"看起来像没跑。
 */
export function taskDuration(task: TaskSummary, now: number): string {
  if (task.startedAt === null) return "未开始";
  const end = task.finishedAt ?? (task.status === "running" ? now : task.startedAt);
  const ms = Math.max(0, end - task.startedAt);
  return formatDuration(ms);
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return "不到 1 秒";
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分`;
}

export interface TimelineEntry {
  label: string;
  at: number;
}

/**
 * 时间线：按时间正序，创建/开始/结束三个节点都要在。
 *
 * 即使 startedAt 与 createdAt 相同也保留两行：用户要看到的是"开始过"这个事实，
 * 而不是一个被去重后只剩"创建"的时间线。
 */
export function taskTimeline(task: TaskSummary): TimelineEntry[] {
  const entries: TimelineEntry[] = [{ label: "创建", at: task.createdAt }];
  if (task.startedAt !== null) entries.push({ label: "开始", at: task.startedAt });
  if (task.finishedAt !== null) entries.push({ label: "结束", at: task.finishedAt });
  return entries.toSorted((a, b) => a.at - b.at);
}
