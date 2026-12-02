import { useEffect, useRef, useState } from "react";
import type {
  TaskArtifact,
  TaskStatus,
  TaskStep,
  TaskStepStatus,
  TaskSummary,
  UsageResponse,
} from "@hibot/protocol";
// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import {
  formatUsageCost,
  formatUsageTokens,
  MAX_TASK_RESUMES,
  TASK_RESUME_LIMIT_DETAIL,
} from "@hibot/protocol/pure";
import { type HibotClient } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { countLabel, type CountState } from "../../../lib/count-label.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { DelayedSkeleton, EmptyState, ErrorState } from "../../../components/feedback.js";
import { ToolCommandIcon } from "../../../components/ui/icons.js";
import { taskTitle } from "../lib/task-title.js";
import {
  commandHead,
  groupTasks,
  TASK_STATUS_LABEL,
  taskDuration,
  taskTimeline,
} from "../task-state.js";
import { RunRevert } from "../../chat/components/run-revert.js";
import { outputHeader } from "./output-header.js";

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
  /** 读输出失败：它决定「最新 N 行」那一行能不能出现，不能和复制失败混用 */
  const [outputReadError, setOutputReadError] = useState<string | null>(null);
  /** 首帧输出有没有读到：没读到之前 0 行 0 字节只是猜测 */
  const [outputLoaded, setOutputLoaded] = useState(false);
  /** 复制等动作失败：只在动作反馈区说，不影响输出行数 */
  const [actionError, setActionError] = useState<string | null>(null);
  const [outputNote, setOutputNote] = useState<string | null>(null);
  const [outputTruncated, setOutputTruncated] = useState(false);
  /** 这条任务名下的用量（"本任务花了多少"）。null = 还没读到 / 没有归属记录 */
  const [taskUsage, setTaskUsage] = useState<UsageResponse | null>(null);
  /** 这一轮的工具步骤与产物（HIB-068）。空数组不是错误：多数对话根本没起后台任务 */
  const [steps, setSteps] = useState<TaskStep[]>([]);
  const [artifacts, setArtifacts] = useState<TaskArtifact[]>([]);
  /**
   * 步骤与产物这一次读到了没有。
   *
   * 空数组既可能是"确实没有"，也可能是"这次没读到"：前者才能写「这一轮没有调用工具」，
   * 后者一个字都不能写。标题里的 (N) 同理——读不到时不给数字，0 与旧值都不行。
   */
  const [stepsState, setStepsState] = useState<CountState>("loading");
  /**
   * 刚复制的是哪一块：命令、输出、每个产物路径各有各的按钮，反馈必须对得上。
   * 用字符串键（产物是 `artifact:<path>`）而不是枚举：产物的数量由数据决定。
   */
  const [copied, setCopied] = useState<string | null>(null);
  /** 面板级的一句话（现在只有"断线了，停不下来"）：要贴在列表上方，别埋在详情里 */
  const [actionNote, setActionNote] = useState<string | null>(null);
  /** 重试按钮的"重试中…"：连点两次会发两个一样的请求 */
  const [retrying, setRetrying] = useState(false);
  /** 续跑中的任务 id：同样防连点（连点会起两个进程，那是真的重复副作用） */
  const [resumingId, setResumingId] = useState<string | null>(null);
  /** 保留产物请求中的 artifactId：防连点 */
  const [retainingId, setRetainingId] = useState<string | null>(null);
  /**
   * 刚续跑成功、列表还没轮询到的那几条。
   *
   * 列表 2 秒轮询一次；等它不如直接用续跑接口的返回值画出来——
   * 否则点完按钮到看见新任务之间有两秒"像是没反应"的空档。
   */
  const [extraTasks, setExtraTasks] = useState<TaskSummary[]>([]);
  // 面板每次被列表轮询重新渲染都会重算"已经跑了多久"，不需要额外定时器
  const now = Date.now();
  /**
   * 这条任务改过的文件归在哪些 run 里（B0 文件历史）。
   *
   * 从步骤反查而不是另存一份：步骤表已经记着"这一轮调了什么工具"，run_id 记在同一行上，
   * 文件快照按 run 存。没有 run_id 的历史步骤（0028 之前的）就不出撤销入口。
   */
  const revertRuns = [
    ...new Set(
      steps
        .map((step) => step.runId)
        .filter((runId): runId is string => typeof runId === "string" && runId !== ""),
    ),
  ];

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
        setOutputLoaded(true);
        setOutputReadError(null);
        if (read.finished) stopPolling();
      } catch (error) {
        if (cancelled) return;
        setOutputReadError(errorText(error));
        stopPolling();
      }
    };

    /**
     * 步骤与产物跟着输出一起拉（同一支定时器）。
     *
     * 只读一次的写法会在"刚点开、这几步还没写进库"时定格成空列表——于是一条正在跑的
     * 任务上写着「这一轮没有调用工具」，而它明明刚跑完两步。
     * 读失败也不能静默留空：那会把"没读到"画成"确实没有"。用一行小提示说出来，
     * 不打断下面真正要看的输出，也不假装知道这一轮调没调工具。
     */
    const pullSteps = async (): Promise<void> => {
      try {
        const detail = await client.getTaskSteps(openId);
        if (cancelled) return;
        setSteps(detail.steps);
        setArtifacts(detail.artifacts);
        setStepsState("ok");
      } catch {
        if (cancelled) return;
        setStepsState("error");
      }
    };

    setOutput("");
    setOutputOffset(0);
    setOutputReadError(null);
    setOutputLoaded(false);
    setActionError(null);
    setOutputNote(null);
    setOutputTruncated(false);
    setSteps([]);
    setArtifacts([]);
    setStepsState("loading");
    void pull();
    void pullSteps();
    timer = setInterval(() => {
      void pull();
      void pullSteps();
    }, 1_500);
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

  // 续跑刚产生、轮询还没带回来的任务先补进来；一旦列表里有它了就用列表那份
  const pending = extraTasks.filter((task) => !tasks.some((known) => known.id === task.id));
  const allTasks = pending.length === 0 ? tasks : [...pending, ...tasks];
  const groups = groupTasks(allTasks);
  /**
   * 这条任务的续跑结果：整条链里 resumed_from 指向它的那条。
   *
   * 用列表（而不是本地记一个"点过了"）判断，是为了让"已重新开始"在关掉面板、
   * 甚至重启应用之后依然成立——那是库里的事实，不是这一次渲染的记忆。
   */
  const resumeChildOf = (taskId: string): TaskSummary | undefined =>
    allTasks.find((task) => task.resumedFrom === taskId);
  // "最新 N 行"是给用户判断"值不值得读"的：空输出不该算成 1 行
  const outputLines = output === "" ? 0 : output.replace(/\n$/, "").split("\n").length;
  const outputHead = outputHeader({
    loading: !outputLoaded,
    error: outputReadError,
    lines: outputLines,
    bytes: outputOffset,
  });

  /** 剪贴板被拒时要说出来：静默失败会被当成"复制成功了但粘不出来" */
  const copy = async (key: string, text: string): Promise<void> => {
    if (!(await copyText(text))) {
      // 动作失败只进动作反馈区：读输出本身可能是好的，不能因此把行数藏掉
      setActionError("复制失败：当前环境不允许访问剪贴板。");
      return;
    }
    setActionError(null);
    setCopied(key);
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

  /**
   * 续跑一条被中断的任务。
   *
   * 宿主不接受"不问就跑"：不可自动续跑的任务（今天是全部命令任务）要求 confirm，
   * 而界面上已经写明"会重新执行、可能重复上次的改动"——用户点这一下就是确认。
   * 失败（409：到上限 / 已经续过 / 刚被别人续了）照原文显示，那是宿主给的人话。
   */
  const startResume = async (task: TaskSummary): Promise<void> => {
    if (offline) {
      setActionNote("现在没连上宿主，续跑送不出去。等上面的黄条消失后再点一次。");
      return;
    }
    setActionNote(null);
    setResumingId(task.id);
    try {
      const next = await client.resumeTask(task.id, { confirm: true });
      setExtraTasks((prev) => [next, ...prev]);
      // 详情接到新那条上：输出与退出码都是新的，老那条已经什么都不会再有了
      setOpenId(next.id);
    } catch (error) {
      setActionNote(errorText(error));
    } finally {
      setResumingId(null);
    }
  };

  const retainArtifact = async (taskId: string, artifactId: string): Promise<void> => {
    setActionError(null);
    setRetainingId(artifactId);
    try {
      const result = await client.retainTaskArtifact(taskId, artifactId);
      if (result.retained) {
        setArtifacts((prev) => prev.map((item) => (item.id === artifactId ? { ...item, retained: true } : item)));
      }
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setRetainingId(null);
    }
  };

  /** 输出是往下长的：想确认"最新一行"时不该让用户自己滚鼠标 */
  const jumpToEnd = (): void => {
    const el = outputRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  };

  /**
   * 被中断任务的续跑入口。
   *
   * 三句话必须同时在场，缺一句用户就得猜：
   * - 这条能不能直接继续（分档来自协议的 resumable，不是界面自己猜的）；
   * - 点下去会发生什么（重跑会重复上次的改动——这是命令任务的天性）；
   * - 已经续过几次了（第 N 次；到上限就不再给按钮，只说先看清楚卡在哪）。
   */
  const renderResume = (task: TaskSummary): React.JSX.Element => {
    const child = resumeChildOf(task.id);
    if (child !== undefined) {
      return (
        <p className="job__resume" data-testid="task-resumed">
          已重新开始（第 {child.resumeCount ?? 1} 次）
        </p>
      );
    }
    if ((task.resumeCount ?? 0) >= MAX_TASK_RESUMES) {
      return (
        <p className="job__resume job__resume--limit" data-testid="task-resume-limit">
          {TASK_RESUME_LIMIT_DETAIL}
        </p>
      );
    }
    const resumable = task.resumable === true;
    const busy = resumingId === task.id;
    return (
      <div className="job__resume">
        <span className="job__resume-hint" data-testid="task-resume-hint">
          {resumable ? "已中断 · 可继续" : "已中断 · 需你确认才重跑"}
        </span>
        {resumable ? null : (
          <span className="job__resume-warning" data-testid="task-resume-warning">
            会重新执行这条命令，可能重复上次已经做出的改动。
          </span>
        )}
        <button
          type="button"
          className="btn btn--sm"
          onClick={() => void startResume(task)}
          disabled={busy}
          aria-busy={busy}
          data-testid="task-resume"
        >
          {busy ? "重启中…" : resumable ? "继续" : "再跑一次"}
        </button>
      </div>
    );
  };

  const renderItem = (task: TaskSummary): React.JSX.Element => {
    const isStopping = stopping.has(task.id);
    const stoppingNow = isStopping && task.status === "running";
    const expanded = task.id === openId;
    const timeline = taskTimeline(task);
    /*
     * 标题说人话：命令原文（`node -e "..."` 那种）是给人核对的证据，不是标题。
     * 认不出来的命令会原样返回截断后的原文——宁可长，也不编。
     */
    const title = taskTitle(task.command);
    return (
      <li className="job" data-testid="job-item" key={task.id}>
        <div className="job__row">
          <span className="job__icon" aria-hidden="true">
            <ToolCommandIcon />
          </span>
          <span className={`job__dot job__dot--${task.status}`} aria-hidden="true" />
          <span className="job__status" data-testid="job-status">
            {stoppingNow ? "停止中…" : TASK_STATUS_LABEL[task.status]}
          </span>
          {/*
            title 属性挂完整命令：标题被截断、或用了一个笼统的说法时，
            鼠标停一下就还能拿到"它到底跑了什么"。
          */}
          <span className="job__kind" data-testid="job-title" title={task.command}>
            {title === "" ? "后台任务" : title}
          </span>
          <span className="job__bot">{task.agentName ?? "HiBot"}</span>
          <span className="job__time">
            {task.status === "running" ? "已跑 " : "耗时 "}
            <span data-testid="task-duration">{taskDuration(task, now)}</span>
          </span>
        </div>
        {/*
          命令降为预览块：它是"这条任务在跑什么"的证据，不是标题。
          单独一行 + 顶部细提示行（命令 / 输出字节与退出码），
          标题位留给上面那句人话标题（taskTitle），卡片头因此只剩"我是谁、跑到哪了"。
          title 属性与详情里的完整命令保证原文一个字都没少——用户核对时还得靠它。
        */}
        <div className="job__preview">
          <div className="job__preview-head">
            <span className="job__preview-label">命令</span>
            <span className="job__meta">
              {task.outputBytes} 字节输出
              {task.exitCode === null ? "" : `　退出码 ${task.exitCode}`}
            </span>
          </div>
          <code className="job__command" title={task.command}>
            {commandHead(task.command)}
          </code>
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
            /*
              停止是列表里的常见动作：一屏五条在跑就是五个实色主按钮，
              和「一个屏幕只有一个实色主操作」直接冲突。改成描边 + 危险色文字，
              按下去仍一眼是"停止"，但整屏不再有五个紫块抢注意力。
            */
            <button
              type="button"
              className={`btn btn--ghost btn--danger btn--sm${isStopping ? " job__stop--busy" : ""}`}
              onClick={() => stopTask(task.id)}
              disabled={isStopping}
              aria-busy={isStopping}
              data-testid="job-stop"
            >
              {isStopping ? "停止中…" : "停止"}
            </button>
          ) : null}
        </div>

        {task.status === "interrupted" ? renderResume(task) : null}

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

            {/*
              步骤与产物（HIB-068）：时间线说的是"这条任务走到哪了"，
              这两块说的是"它具体做了哪些事、留下了哪些文件"——后者才是用户复盘时要的。
            */}
            <div className="job__section-title">{countLabel("步骤", steps.length, stepsState)}</div>
            <div data-testid="task-steps">
              {/*
                读失败时只说"没读到"：空数组不能替失败背书，标题也不再给数字。
                加载中同样不画空态——数字没到之前，任何断言都是在猜。
              */}
              {stepsState === "error" ? (
                <p className="job__note" role="status" data-testid="task-steps-error">
                  步骤没读到，稍后会自动重试。
                </p>
              ) : null}
              {steps.length === 0 ? (
                stepsState === "ok" ? (
                  <p className="job__group-empty">这一轮没有调用工具</p>
                ) : null
              ) : (
                <ol className="job__timeline">
                  {steps.map((step) => (
                    <li
                      className={`job__point job__step job__point--${stepTone(step.status)}`}
                      key={step.id}
                      data-testid="task-step"
                      data-status={step.status}
                      /*
                       * 长命令会被省略号截掉一半：悬停和读屏必须能拿到**完整**的
                       * 命令与结果摘要。title 只放 note 会让被截的 label 永远看不见。
                       */
                      aria-label={`第 ${step.seq} 步：${step.label}${step.note === null ? "" : `，${step.note}`}，${STEP_STATUS_LABEL[step.status]}，耗时 ${formatStepMs(step.finishedAt - step.startedAt)}`}
                      title={step.note === null ? step.label : `${step.label} · ${step.note}`}
                    >
                      <span className="job__step-seq">{step.seq}</span>
                      <span className="job__step-label">{step.label}</span>
                      <span className="job__step-ms">{formatStepMs(step.finishedAt - step.startedAt)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <TaskArtifactsList
              artifacts={artifacts}
              stepsState={stepsState}
              copied={copied}
              retainingId={retainingId}
              onCopy={(key, text) => void copy(key, text)}
              onRetain={(artifactId) => void retainArtifact(task.id, artifactId)}
            />

            {/*
              撤销这个任务的所有改动：入口排在产物之后——用户先看清"它产出了什么"，
              再决定要不要把这一整批改动退回去。二次确认里会逐条列出会动哪些文件。
            */}
            {revertRuns.length === 0 ? null : (
              <RunRevert client={client} runIds={revertRuns} label="撤销这个任务的所有改动" />
            )}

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
              {outputHead.show ? <span data-testid="task-output-lines">{outputHead.text}</span> : null}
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
            {actionError === null ? null : (
              <div
                className="settings__status settings__status--bad"
                role="alert"
                data-testid="task-output-action-error"
              >
                {actionError}
              </div>
            )}
            {outputReadError === null ? null : (
              <div
                className="settings__status settings__status--bad"
                role="alert"
                data-testid="task-output-error"
              >
                {outputReadError}
              </div>
            )}
            {outputNote === null ? null : (
              <div className="job__note" data-testid="task-output-note">
                {outputNote}
              </div>
            )}
            <pre className="job__output" data-testid="job-output" ref={outputRef}>
              {/*
                读失败时同样不能写「（还没有输出）」：那是断言，而我们并不知道。
                还没读到首帧时也一样——空白比一句错误的"没有输出"诚实。
                outputNote 有值时（宿主重启、旧输出不可读）本来就有专门的说明，不重复。
              */}
              {output === ""
                ? outputLoaded && outputReadError === null && outputNote === null
                  ? "（还没有输出）"
                  : ""
                : output}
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
        className="settings__panel settings__panel--jobs dialog-shell"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tasks-title"
        data-testid="jobs-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <div className="dialog-shell__head">
          <h2 className="settings__title" id="tasks-title">
            任务
          </h2>
          <p className="settings__intro">
            超过 5 秒的命令会转到这里继续跑。进行中的可以看输出、随时停止；完成的会留在列表里，重启也还在。
          </p>
          <button type="button" className="dialog-close" aria-label="关闭" onClick={onClose}>×</button>
        </div>
        <div className="dialog-shell__body">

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

/** 一步的结局文案。三种和工具卡的终态一一对应，不另造一套说法 */
const STEP_STATUS_LABEL: Record<TaskStepStatus, string> = {
  ok: "完成",
  error: "失败",
  denied: "被拒绝",
};

/**
 * 步骤圆点的语气。
 *
 * 复用时间线那套颜色（绿/红/琥珀）：同一个面板里"绿=成了、红=错了"必须一个含义，
 * 换一套色只会让用户重新学一遍。denied 用警告色而不是红色——用户自己拒掉的操作
 * 不是故障。
 */
function stepTone(status: TaskStepStatus): "ok" | "bad" | "warn" {
  switch (status) {
    case "ok":
      return "ok";
    case "error":
      return "bad";
    case "denied":
      return "warn";
  }
}

/**
 * 一步的耗时。
 *
 * 不用 formatDuration（它把 <1 秒统一说成"不到 1 秒"）：工具调用绝大多数是几十毫秒，
 * 一句话盖住整段等于把"这一步是不是明显变慢了"这条信息扔了。
 */
function formatStepMs(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 1_000) return `${value} 毫秒`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)} 秒`;
  return `${Math.floor(value / 60_000)} 分 ${Math.round((value % 60_000) / 1_000)} 秒`;
}

/** 产物大小。这不是账单，一位小数就够看出"几 KB 的小文件"还是"几 MB 的包" */
function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

export function TaskArtifactsList({
  artifacts,
  stepsState,
  copied = null,
  retainingId = null,
  onCopy,
  onRetain,
}: {
  artifacts: readonly TaskArtifact[];
  stepsState: CountState;
  copied?: string | null;
  retainingId?: string | null;
  onCopy: (key: string, text: string) => void;
  onRetain: (artifactId: string) => void;
}): React.JSX.Element {
  const activeCount = artifacts.filter((artifact) => artifact.deletedAt === null).length;

  return (
    <>
      <div className="job__section-title">{countLabel("产物", activeCount, stepsState)}</div>
      <div data-testid="task-artifacts">
        {stepsState === "error" ? (
          <p className="job__note" role="status" data-testid="task-artifacts-error">
            产物没读到，稍后会自动重试。
          </p>
        ) : null}
        {artifacts.length === 0 ? (
          stepsState === "ok" ? (
            <p className="job__group-empty">这一轮没有写文件</p>
          ) : null
        ) : (
          <ul className="job__artifacts">
            {artifacts.map((artifact) => {
              const key = `artifact:${artifact.path}`;
              const expired = artifact.deletedAt !== null;
              return (
                <li
                  className={`job__artifact${expired ? " job__artifact--expired" : ""}`}
                  key={artifact.id}
                  data-testid="task-artifact"
                >
                  {expired ? (
                    <>
                      <span className="job__artifact-path" title={artifact.path}>{artifact.path}</span>
                      <span className="job__artifact-size">{formatBytes(artifact.bytes)}</span>
                      <span className="job__artifact-expired" data-testid="artifact-expired">已过期</span>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="job__artifact-path"
                        onClick={() => onCopy(key, artifact.path)}
                        aria-label={`复制路径 ${artifact.path}`}
                        title={artifact.path}
                      >
                        {artifact.path}
                      </button>
                      <span className="job__artifact-size">{formatBytes(artifact.bytes)}</span>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => onCopy(key, artifact.path)}
                      >
                        {copied === key ? "已复制" : "复制"}
                      </button>
                      {artifact.retained ? (
                        <button type="button" className="btn btn--ghost btn--sm" data-testid="artifact-retained" disabled>
                          已保留
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          data-testid="artifact-retain"
                          disabled={retainingId === artifact.id}
                          onClick={() => onRetain(artifact.id)}
                        >
                          {retainingId === artifact.id ? "保留中…" : "保留这个产物"}
                        </button>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}
