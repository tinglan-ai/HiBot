import { describe, expect, it } from "vitest";
import type { TaskSummary } from "@hibot/protocol";
import {
  commandHead,
  formatDuration,
  groupTasks,
  TASK_STATUS_LABEL,
  taskDuration,
  taskTimeline,
} from "./task-state.js";

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "t-1",
    sessionId: "s-1",
    agentId: "default",
    agentName: "HiBot",
    jobId: "j-1",
    command: "npm test",
    status: "running",
    createdAt: 1_000,
    startedAt: 1_000,
    finishedAt: null,
    exitCode: null,
    outputBytes: 0,
    ...overrides,
  };
}

describe("任务分组", () => {
  it("running 进进行中，其余终态（含 interrupted）进已完成", () => {
    const groups = groupTasks([
      task({ id: "a", status: "running" }),
      task({ id: "b", status: "done" }),
      task({ id: "c", status: "interrupted" }),
      task({ id: "d", status: "failed" }),
    ]);
    expect(groups.active.map((t) => t.id)).toEqual(["a"]);
    expect(groups.done.map((t) => t.id)).toEqual(["b", "c", "d"]);
  });
});

describe("任务展示", () => {
  it("命令只取首个非空行：多行脚本不能把卡片撑爆", () => {
    expect(commandHead("\n  npm test  \nnode build.js")).toBe("npm test");
    expect(commandHead("  ")).toBe("");
  });

  it("状态文案把 interrupted 和 failed 分开，不把宿主重启说成失败", () => {
    expect(TASK_STATUS_LABEL.running).toBe("运行中");
    expect(TASK_STATUS_LABEL.done).toBe("已完成");
    expect(TASK_STATUS_LABEL.killed).toBe("已停止");
    expect(TASK_STATUS_LABEL.interrupted).toBe("已中断");
    expect(TASK_STATUS_LABEL.failed).toBe("失败");
  });

  it("耗时：进行中按 now 算，结束按 finishedAt 算，未开始不冒充 0 秒", () => {
    const running = task({ startedAt: 10_000 });
    expect(taskDuration(running, 13_400)).toBe("3 秒");
    expect(taskDuration(task({ startedAt: 10_000, finishedAt: 15_000, status: "done" }), 99_999)).toBe("5 秒");
    expect(taskDuration(task({ startedAt: null }), 99_999)).toBe("未开始");
  });

  it("时长格式化：秒 / 分秒 / 小时分，边界向下取整不出现 0 秒", () => {
    expect(formatDuration(0)).toBe("不到 1 秒");
    expect(formatDuration(999)).toBe("不到 1 秒");
    expect(formatDuration(1_000)).toBe("1 秒");
    expect(formatDuration(65_000)).toBe("1 分 5 秒");
    expect(formatDuration(120_000)).toBe("2 分钟");
    expect(formatDuration(3_600_000)).toBe("1 小时");
    expect(formatDuration(3_900_000)).toBe("1 小时 5 分");
  });

  it("时间线按时间正序，创建/开始/结束都保留（同一时刻也不去重）", () => {
    const running = task({ createdAt: 1_000, startedAt: 1_000 });
    expect(taskTimeline(running).map((e) => e.label)).toEqual(["创建", "开始"]);

    const done = task({ createdAt: 1_000, startedAt: 2_000, finishedAt: 3_000, status: "done" });
    expect(taskTimeline(done).map((e) => e.label)).toEqual(["创建", "开始", "结束"]);

    // 机器时钟回拨也不能把顺序排乱：这里按数值正序，不按字段顺序
    const weird = task({ createdAt: 3_000, startedAt: 1_000, finishedAt: 2_000, status: "done" });
    expect(taskTimeline(weird).map((e) => e.at)).toEqual([1_000, 2_000, 3_000]);
  });
});
