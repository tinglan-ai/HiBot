import { useEffect, useState } from "react";
import type {
  JobSummary,
} from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { formatLastActive } from "../../../lib/time.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";

/** 授权范围的中文。用户不需要知道 `exact_args` 是什么意思，只需要知道"它被允许了什么"。 */
/** 后台任务的状态文案。四个状态都要能一眼分清——"已停止"和"已超时"是两件事。 */
const JOB_STATUS_LABEL: Record<JobSummary["status"], string> = {
  running: "运行中",
  exited: "已完成",
  killed: "已停止",
  timedOut: "已超时",
};

/**
 * 后台任务面板。
 *
 * run_command 超过 5 秒会转后台。在那之前它只是对话里的一行文本和一句
 * "已转到后台 jobId=xxx"——用户看不见它、也停不了。这个面板就是那个入口：
 * 还在跑吗、跑到哪了、现在停不停。
 *
 * 轮询分两层：外层列表由 App 统一拉（徽标也要用），这里只在用户点开某一条时
 * 按 offset 追它的增量输出，任务到终态就停——已结束的任务不值得每秒一个请求。
 */
export function JobsPanel({
  client,
  jobs,
  stopping,
  onClose,
  onStop,
}: {
  client: HibotClient;
  jobs: JobSummary[];
  /** 已经点了停止、进程还没退出的任务 id */
  stopping: ReadonlySet<string>;
  onClose: () => void;
  onStop: (jobId: string) => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const [openId, setOpenId] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [outputOffset, setOutputOffset] = useState(0);
  const [outputError, setOutputError] = useState<string | null>(null);

  // 打开某条任务的输出：先全量，再按 nextOffset 追增量；到终态就停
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
        const read = await client.readJob(openId, nextOffset);
        if (cancelled) return;
        if (read.chunk !== "") {
          setOutput((cur) => (nextOffset === 0 ? read.chunk : cur + read.chunk));
        }
        nextOffset = read.nextOffset;
        setOutputOffset(read.nextOffset);
        setOutputError(null);
        if (read.snapshot.status !== "running") stopPolling();
      } catch (error) {
        if (cancelled) return;
        setOutputError(errorText(error));
        stopPolling();
      }
    };

    setOutput("");
    setOutputOffset(0);
    setOutputError(null);
    void pull();
    timer = setInterval(() => void pull(), 1_500);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [client, openId]);

  const active = jobs.find((job) => job.id === openId) ?? null;

  return (
    <div className="settings" data-testid="jobs-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--jobs"
        role="dialog"
        aria-modal="true"
        aria-labelledby="jobs-title"
        data-testid="jobs-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="jobs-title">
          后台任务
        </h2>
        <p className="settings__intro">
          超过 5 秒的命令会转到这里继续跑。它还在你的电脑上，你可以随时看输出或停掉。
        </p>

        {jobs.length === 0 ? (
          <p className="panel__empty">没有后台任务。长命令跑起来之后会出现在这里。</p>
        ) : (
          <ul className="jobs">
            {jobs.map((job) => {
              const isStopping = stopping.has(job.id);
              return (
                <li className="job" data-testid="job-item" key={job.id}>
                  <div className="job__head">
                    <span className={`job__status job__status--${job.status}`} data-testid="job-status">
                      {isStopping && job.status === "running" ? "停止中…" : JOB_STATUS_LABEL[job.status]}
                    </span>
                    <span className="job__time">始于 {formatLastActive(job.startedAt, Date.now())}</span>
                  </div>
                  <code className="job__command" title={job.command}>
                    {job.command}
                  </code>
                  <div className="job__meta">
                    {job.outputChars} 字符输出
                    {job.truncated ? "（已达缓冲上限，不再增长）" : ""}
                    {job.exitCode === null ? "" : `　退出码 ${job.exitCode}`}
                  </div>
                  <div className="job__actions">
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => setOpenId(job.id === openId ? null : job.id)}
                      data-testid="job-view"
                    >
                      {job.id === openId ? "收起输出" : "看输出"}
                    </button>
                    {job.status === "running" ? (
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => onStop(job.id)}
                        disabled={isStopping}
                        data-testid="job-stop"
                      >
                        {isStopping ? "停止中…" : "停止"}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {active === null ? null : (
          <div className="job__output-wrap">
            <div className="job__output-head">
              输出（{outputOffset} 字符）
              {active.truncated ? "　已达缓冲上限，更早的输出没有保留" : ""}
            </div>
            {outputError === null ? null : (
              <div className="settings__status settings__status--bad" role="alert">
                {outputError}
              </div>
            )}
            <pre className="job__output" data-testid="job-output">
              {output === "" ? "（还没有输出）" : output}
            </pre>
          </div>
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
