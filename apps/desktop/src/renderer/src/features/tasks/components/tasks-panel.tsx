import { useEffect, useRef, useState } from "react";
import { formatUsageCost, formatUsageTokens, type TaskStatus, type TaskSummary, type UsageResponse } from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { DelayedSkeleton, EmptyState, ErrorState } from "../../../components/feedback.js";
import {
  commandHead,
  groupTasks,
  TASK_STATUS_LABEL,
  taskDuration,
  taskTimeline,
} from "../task-state.js";

/** 空态引导用的示例：够长、能转后台，又不依赖具体项目结构 */
const EXAMPLE_COMMAND = "npm test";

/** 复制反馈的统一时长：短到不挡视线，长到够看一眼 */
const COPIED_FLASH_MS = 1_500;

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
  loading = false,
  loadError = null,
  onRetry,
  offline = false,
  onClose,
  onStop,
  onUseExample,
}: {
  client: HibotClient;
  tasks: TaskSummary[];
  /** 已经点了停止、进程还没退出的任务 id */
  stopping: ReadonlySet<string>;
  /**
   * 还没成功拉到过一次列表。
   *
   * 传"没拉到过"而不是"此刻在请求"：列表每 5 秒轮询一次，用后者会让面板
   * 每轮都闪一下骨架——那正是"加载中不能先画空态"要防的另一面。
   */
  loading?: boolean;
  /** 列表拉取失败的原因。有它就不能把空数组画成「还没有任务」 */
  loadError?: string | null;
  /** 错误态里的重试：真的重新拉一次列表 */
  onRetry?: () => Promise<void>;
  /** 界面认为现在断线了：停止命令送不出去，要说出来 */
  offline?: boolean;
  onClose: () => void;
  onStop: (taskId: string) => void;
  /** 空态引导：把示例命令填进对话输入框（由 App 实现，面板不直接碰草稿状态） */
  onUseExample: (command: string) => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const outputRef = useRef<HTMLPreElement>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [outputOffset, setOutputOffset] = useState(0);
  const [outputError, setOutputError] = useState<string | null>(null);
  const [outputNote, setOutputNote] = useState<string | null>(null);
  const [outputTruncated, setOutputTruncated] = useState(false);
  /** 这条任务名下的用量（"本任务花了多少"）。null = 还没读到 / 没有归属记录 */
  const [taskUsage, setTaskUsage] = useState<UsageResponse | null>(null);
  /** 刚复制的是哪一块：命令和输出各有一个按钮，反馈必须对得上 */
  const [copied, setCopied] = useState<"command" | "output" | null>(null);
  /** 面板级的一句话（现在只有"断线了，停不下来"）：要贴在列表上方，别埋在详情里 */
  const [actionNote, setActionNote] = useState<string | null>(null);
  /** 重试按钮的"重试中…"：连点两次会发两个一样的请求 */
  const [retrying, setRetrying] = useState(false);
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

  /**
   * 这条任务花了多少。
   *
   * 单独一条 effect、只在展开时读一次：用量是回合结束那一刻定死的，不像输出还会长。
   * 读不到就静默留空——账没记上是账的问题，不该让任务详情整块报错、连命令都看不到。
   */
  useEffect(() => {
    if (openId === null) {
      setTaskUsage(null);
      return;
    }
    let cancelled = false;
    setTaskUsage(null);
    void (async () => {
      try {
        const result = await client.getUsage({ taskId: openId });
        if (!cancelled) setTaskUsage(result);
      } catch {
        if (!cancelled) setTaskUsage(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, openId]);

  const groups = groupTasks(tasks);
  // "最新 N 行"是给用户判断"值不值得读"的：空输出不该算成 1 行
  const outputLines = output === "" ? 0 : output.replace(/\n$/, "").split("\n").length;

  /** 剪贴板被拒时要说出来：静默失败会被当成"复制成功了但粘不出来" */
  const copy = async (what: "command" | "output", text: string): Promise<void> => {
    if (!(await copyText(text))) {
      setOutputError("复制失败：当前环境不允许访问剪贴板。");
      return;
    }
    setCopied(what);
    window.setTimeout(() => setCopied(null), COPIED_FLASH_MS);
  };

  /**
   * 错误态里的重试。
   *
   * 等一次真实的请求再解锁按钮：立刻解锁等于"点了没反应"，
   * 用户会以为重试没用。
   */
  const retry = async (): Promise<void> => {
    if (onRetry === undefined) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  /** 停止命令离线时送不出去：说出来，而不是让按钮看着能点却毫无反应 */
  const stopTask = (taskId: string): void => {
    if (offline) {
      setActionNote("现在没连上宿主，停止命令送不出去。等上面的黄条消失后再点一次。");
      return;
    }
    setActionNote(null);
    onStop(taskId);
  };

  /** 输出是往下长的：想确认"最新一行"时不该让用户自己滚鼠标 */
  const jumpToEnd = (): void => {
    const el = outputRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  };

  const renderItem = (task: TaskSummary): React.JSX.Element => {
    const isStopping = stopping.has(task.id);
    const stoppingNow = isStopping && task.status === "running";
    const expanded = task.id === openId;
    const timeline = taskTimeline(task);
    return (
      <li className="job" data-testid="job-item" key={task.id}>
        <div className="job__row">
          <span className={`job__dot job__dot--${task.status}`} aria-hidden="true" />
          <span className="job__status" data-testid="job-status">
            {stoppingNow ? "停止中…" : TASK_STATUS_LABEL[task.status]}
          </span>
          <code className="job__command" title={task.command}>
            {commandHead(task.command)}
          </code>
          <span className="job__bot">{task.agentName ?? "HiBot"}</span>
          <span className="job__time">
            {task.status === "running" ? "已跑 " : "耗时 "}
            <span data-testid="task-duration">{taskDuration(task, now)}</span>
          </span>
        </div>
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
              className={`btn btn--sm${isStopping ? " job__stop--busy" : ""}`}
              onClick={() => stopTask(task.id)}
              disabled={isStopping}
              aria-busy={isStopping}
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
                <li
                  className={`job__point job__point--${timelineTone(entry.label, task.status)}`}
                  key={`${entry.label}-${entry.at}`}
                >
                  <span className="job__timeline-label">{entry.label}</span>
                  <time dateTime={new Date(entry.at).toISOString()}>{formatTimelineTime(entry.at)}</time>
                </li>
              ))}
            </ol>

            {taskUsage !== null && taskUsage.total.totalTokens > 0 ? (
              /*
               * 只在这一轮**刚好只起了这一个**任务时才有数（见 host 的 TurnState.taskIds）：
               * 一轮起两条命令时分不清谁花了多少，平摊出来的数字是编的，不如不显示。
               * 带 ≈ 是因为钱是折算的，不是账单。
               */
              <div className="usage__task" data-testid="task-usage">
                本任务 ≈ {formatUsageTokens(taskUsage.total.totalTokens)} tokens · ≈{" "}
                {formatUsageCost(taskUsage.total.costUsd)}
              </div>
            ) : null}

            <div className="job__section-title">
              命令
              <button
                type="button"
                className="btn btn--ghost btn--sm job__copy"
                onClick={() => void copy("command", task.command)}
                data-testid="task-copy"
              >
                {copied === "command" ? "已复制" : "复制命令"}
              </button>
            </div>
            <pre className="job__command-full">{task.command}</pre>

            <div className="job__output-head">
              <span data-testid="task-output-lines">
                最新 {outputLines} 行 · {outputOffset} 字节
              </span>
              {outputTruncated ? <span>已达缓冲上限，更早的输出没有保留</span> : null}
              <span className="job__output-actions">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void copy("output", output)}
                  data-testid="task-output-copy"
                >
                  {copied === "output" ? "已复制" : "复制"}
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={jumpToEnd}
                  data-testid="task-output-jump"
                >
                  跳到末尾
                </button>
              </span>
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
            <pre className="job__output" data-testid="job-output" ref={outputRef}>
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

        {/*
          四种状态分开（HIB-153）：拉取中 / 拉取失败 / 真的没有 / 有内容。
          以前这里只有"空"与"有"两种：GET /v1/tasks 失败一次，面板就写「还没有任务」——
          任务其实还在库里，用户以为它被清理了（用 route 故意打 500 复现过）。
        */}
        {loadError === null ? null : (
          <ErrorState
            title="没能读到任务列表"
            detail={loadError}
            onRetry={onRetry === undefined ? undefined : () => void retry()}
            retrying={retrying}
            testId="task-load-error"
            retryTestId="task-load-retry"
          />
        )}

        {actionNote === null ? null : (
          <div
            className="settings__status settings__status--bad"
            role="alert"
            data-testid="task-action-note"
          >
            {actionNote}
          </div>
        )}

        {loadError !== null && tasks.length === 0 ? null : loading && tasks.length === 0 ? (
          <DelayedSkeleton lines={4} label="正在读取任务列表" testId="task-skeleton" />
        ) : tasks.length === 0 ? (
          <EmptyState
            title="还没有任务"
            hint="超过 5 秒的命令会转到这里继续跑。可以让 Bot 跑一个长命令试试，比如安装依赖或跑测试。"
            action={{
              label: "填入示例命令",
              onClick: () => onUseExample(EXAMPLE_COMMAND),
              testId: "task-empty-example",
            }}
            testId="task-empty"
          />
        ) : (
          <>
            <section className="job__group" data-testid="task-group-active">
              <h3 className="job__group-title">
                进行中
                <span className="job__group-count">（{groups.active.length}）</span>
              </h3>
              {groups.active.length === 0 ? (
                <p className="job__group-empty">没有正在跑的任务。</p>
              ) : (
                <ul className="jobs">{groups.active.map(renderItem)}</ul>
              )}
            </section>
            <section className="job__group" data-testid="task-group-done">
              <h3 className="job__group-title">
                已完成
                <span className="job__group-count">（{groups.done.length}）</span>
              </h3>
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

/**
 * 时间线圆点的语气。
 *
 * 只有"结束"这一点的颜色有意义：它跟着任务终态走（完成绿 / 失败红 / 被人停掉是琥珀）。
 * 创建是中性、开始是品牌色——扫一眼就知道走到哪一步、最后结果是什么。
 */
function timelineTone(
  label: string,
  status: TaskStatus,
): "neutral" | "brand" | "ok" | "bad" | "warn" {
  if (label === "开始") return "brand";
  if (label !== "结束") return "neutral";
  switch (status) {
    case "done":
      return "ok";
    case "failed":
      return "bad";
    case "killed":
      return "warn";
    default:
      return "neutral";
  }
}
