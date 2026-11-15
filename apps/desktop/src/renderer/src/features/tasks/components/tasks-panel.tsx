import { useEffect, useState } from "react";
import type { TaskSummary } from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import {
  commandHead,
  groupTasks,
  TASK_STATUS_LABEL,
  taskDuration,
  taskTimeline,
} from "../task-state.js";

/** 空态引导用的示例：够长、能转后台，又不依赖具体项目结构 */
const EXAMPLE_COMMAND = "npm test";

/**
 * 任务面板（HIB-066/067）。
 *
 * 和旧「后台任务」面板的区别：
 * - 数据来自 /v1/tasks（落库），重启后依然能看到历史任务；
 * - 分「进行中 / 已完成」两组，而不是一锅端；
 * - 点开详情能看到时间线与增量输出；旧输出随宿主重启消失时明确说明原因。
 *
 * 轮询策略沿用旧面板：列表由 App 拉（徽标也要用），这里只在用户点开某条时
 * 按 offset 追它的输出，任务到终态就停。
 */
export function TasksPanel({
  client,
  tasks,
  stopping,
  onClose,
  onStop,
  onUseExample,
}: {
  client: HibotClient;
  tasks: TaskSummary[];
  /** 已经点了停止、进程还没退出的任务 id */
  stopping: ReadonlySet<string>;
  onClose: () => void;
  onStop: (taskId: string) => void;
  /** 空态引导：把示例命令填进对话输入框（由 App 实现，面板不直接碰草稿状态） */
  onUseExample: (command: string) => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const [openId, setOpenId] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [outputOffset, setOutputOffset] = useState(0);
  const [outputError, setOutputError] = useState<string | null>(null);
  const [outputNote, setOutputNote] = useState<string | null>(null);
  const [outputTruncated, setOutputTruncated] = useState(false);
  const [copied, setCopied] = useState(false);
  // 面板每次被列表轮询重新渲染都会重算"已经跑了多久"，不需要额外定时器
  const now = Date.now();

  // 打开某条任务：先全量，再按 nextOffset 追增量；到终态就停
  useEffect(() => {
    if (openId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let nextOffset = 0;

    const stopPolling = (): void => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    const pull = async (): Promise<void> => {
      try {
        const read = await client.readTaskOutput(openId, nextOffset);
        if (cancelled) return;
        if (read.output !== "") {
          setOutput((current) => (nextOffset === 0 ? read.output : current + read.output));
        }
        nextOffset = read.nextOffset;
        setOutputOffset(read.nextOffset);
        setOutputNote(read.note ?? null);
        setOutputTruncated(read.truncated === true);
        setOutputError(null);
        if (read.finished) stopPolling();
      } catch (error) {
        if (cancelled) return;
        setOutputError(errorText(error));
        stopPolling();
      }
    };

    setOutput("");
    setOutputOffset(0);
    setOutputError(null);
    setOutputNote(null);
    setOutputTruncated(false);
    void pull();
    timer = setInterval(() => void pull(), 1_500);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [client, openId]);

  const groups = groupTasks(tasks);

  const copyCommand = async (task: TaskSummary): Promise<void> => {
    try {
      await navigator.clipboard.writeText(task.command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setOutputError("复制失败：当前环境不允许访问剪贴板。");
    }
  };

  const renderItem = (task: TaskSummary): React.JSX.Element => {
    const isStopping = stopping.has(task.id);
    const expanded = task.id === openId;
    const timeline = taskTimeline(task);
    return (
      <li className="job" data-testid="job-item" key={task.id}>
        <div className="job__head">
          <span className={`job__status job__status--${task.status}`} data-testid="job-status">
            {isStopping && task.status === "running" ? "停止中…" : TASK_STATUS_LABEL[task.status]}
          </span>
          <span className="job__time">
            {task.agentName ?? "HiBot"} · {task.status === "running" ? "已跑 " : "耗时 "}
            <span data-testid="task-duration">{taskDuration(task, now)}</span>
          </span>
        </div>
        <code className="job__command" title={task.command}>
          {commandHead(task.command)}
        </code>
        <div className="job__meta">
          {task.outputBytes} 字节输出
          {task.exitCode === null ? "" : `　退出码 ${task.exitCode}`}
        </div>
        <div className="job__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setOpenId(expanded ? null : task.id)}
            data-testid="job-view"
          >
            {expanded ? "收起详情" : "查看详情"}
          </button>
          {task.status === "running" ? (
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => onStop(task.id)}
              disabled={isStopping}
              data-testid="job-stop"
            >
              {isStopping ? "停止中…" : "停止"}
            </button>
          ) : null}
        </div>

        {expanded ? (
          <div className="job__detail">
            <div className="job__section-title">时间线</div>
            <ol className="job__timeline" data-testid="task-detail-timeline">
              {timeline.map((entry) => (
                <li key={`${entry.label}-${entry.at}`}>
                  <span className="job__timeline-label">{entry.label}</span>
                  <time dateTime={new Date(entry.at).toISOString()}>{formatTimelineTime(entry.at)}</time>
                </li>
              ))}
            </ol>

            <div className="job__section-title">
              命令
              <button
                type="button"
                className="btn btn--ghost btn--sm job__copy"
                onClick={() => void copyCommand(task)}
                data-testid="task-copy"
              >
                {copied ? "已复制" : "复制命令"}
              </button>
            </div>
            <pre className="job__command-full">{task.command}</pre>

            <div className="job__output-head">
              输出（{outputOffset} 字节）
              {outputTruncated ? "　已达缓冲上限，更早的输出没有保留" : ""}
            </div>
            {outputError === null ? null : (
              <div className="settings__status settings__status--bad" role="alert">
                {outputError}
              </div>
            )}
            {outputNote === null ? null : (
              <div className="job__note" data-testid="task-output-note">
                {outputNote}
              </div>
            )}
            <pre className="job__output" data-testid="job-output">
              {output === "" ? (outputNote === null ? "（还没有输出）" : "") : output}
            </pre>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <div className="settings" data-testid="jobs-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--jobs"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tasks-title"
        data-testid="jobs-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="tasks-title">
          任务
        </h2>
        <p className="settings__intro">
          超过 5 秒的命令会转到这里继续跑。进行中的可以看输出、随时停止；完成的会留在列表里，重启也还在。
        </p>

        {tasks.length === 0 ? (
          <div className="job__empty" data-testid="task-empty">
            <p className="panel__empty">还没有任务。可以让 Bot 跑一个长命令试试，比如安装依赖或跑测试。</p>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => onUseExample(EXAMPLE_COMMAND)}
              data-testid="task-empty-example"
            >
              填入示例命令
            </button>
          </div>
        ) : (
          <>
            <section className="job__group" data-testid="task-group-active">
              <h3 className="job__group-title">进行中（{groups.active.length}）</h3>
              {groups.active.length === 0 ? (
                <p className="job__group-empty">没有正在跑的任务。</p>
              ) : (
                <ul className="jobs">{groups.active.map(renderItem)}</ul>
              )}
            </section>
            <section className="job__group" data-testid="task-group-done">
              <h3 className="job__group-title">已完成（{groups.done.length}）</h3>
              {groups.done.length === 0 ? (
                <p className="job__group-empty">完成的任务会出现在这里。</p>
              ) : (
                <ul className="jobs">{groups.done.map(renderItem)}</ul>
              )}
            </section>
          </>
        )}

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/** 两位补零。提到模块层：每次渲染都重建一个一样的函数没有意义 */
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 时间线时间：同一天只给时分秒，跨天带月日；用户不用在脑子里换算日期 */
function formatTimelineTime(at: number): string {
  const d = new Date(at);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const sameDay = new Date().toDateString() === d.toDateString();
  return sameDay ? time : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}
