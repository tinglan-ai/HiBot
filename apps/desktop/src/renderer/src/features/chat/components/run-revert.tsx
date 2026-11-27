import { useState } from "react";
import type { RunPreview, RunRevertResult } from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import "./run-revert.css";

/**
 * 「撤销这一轮」（B0）。
 *
 * 两段式：点一下先拉清单（会恢复哪些、会删哪些、哪几个撤不回来），用户点头才真的回放。
 * 撤销会改磁盘上的文件，而且改的是**这一轮之外**的内容——没有确认就直接动是危险操作。
 *
 * 撤销完还给一个「撤销这次撤销」：宿主在回放之前先把这批文件的当前内容记进了新的 run，
 * 所以误点一次不至于不可挽回。这颗按钮就是拿那个 run 再放一遍。
 *
 * 一处组件、两个入口（工具卡 / 任务详情）：同一件事在两个地方长得不一样，
 * 用户就得学两套。"这一轮"与"这个任务的所有改动"只是 runIds 多少的差别。
 */

/** 面板此刻在哪一步。done 与 error 各自带自己的内容，不用再回头看上一个状态 */
type RevertStep =
  | { kind: "idle" }
  | { kind: "previewing" }
  | { kind: "confirm"; previews: RunPreview[] }
  | { kind: "reverting" }
  | { kind: "done"; results: RunRevertResult[] }
  | { kind: "error"; detail: string };

const ACTION_LABEL: Record<"restore" | "delete" | "skip", string> = {
  restore: "恢复",
  delete: "删除",
  skip: "撤不回来",
};

/** 一次撤销里各类文件的条数与路径。界面只说数，路径列在下面 */
function countActions(previews: readonly RunPreview[]): { restore: number; remove: number; skip: number } {
  let restore = 0;
  let remove = 0;
  let skip = 0;
  for (const preview of previews) {
    for (const file of preview.files) {
      if (file.action === "restore") restore += 1;
      else if (file.action === "delete") remove += 1;
      else skip += 1;
    }
  }
  return { restore, remove, skip };
}

function totalOf(results: readonly RunRevertResult[], key: "restored" | "removed"): number {
  return results.reduce((sum, result) => sum + result[key].length, 0);
}

function failuresOf(results: readonly RunRevertResult[]): Array<{ path: string; reason: string }> {
  return results.flatMap((result) => result.failedFiles);
}

export function RunRevert({
  client,
  runIds,
  label,
}: {
  client: HibotClient;
  /** 要撤销的 run。任务详情里可能不止一个（一轮一组的撤销单元） */
  runIds: readonly string[];
  /** 入口按钮的文案：「撤销这一轮」/「撤销这个任务的所有改动」 */
  label: string;
}): React.JSX.Element | null {
  const [step, setStep] = useState<RevertStep>({ kind: "idle" });
  /** 当前要撤销的 run。撤销成功后换成 undoRunId，"撤销这次撤销"就靠它 */
  const [target, setTarget] = useState<string[]>([...runIds]);

  const preview = async (ids: readonly string[]): Promise<void> => {
    setStep({ kind: "previewing" });
    try {
      const previews = await Promise.all(ids.map((runId) => client.previewRun(runId)));
      setStep({ kind: "confirm", previews });
    } catch (error) {
      // 没有可撤销的改动（404）也走这里：给用户一句人话，而不是一个只会转圈的按钮
      setStep({ kind: "error", detail: errorText(error) });
    }
  };

  const revert = async (ids: readonly string[]): Promise<void> => {
    // 撤销中只给一句"正在撤销"：清单已经在确认那一步给过了（"撤销这次撤销"根本没有清单）
    setStep({ kind: "reverting" });
    try {
      // 逐个来而不是并行：同一个文件可能出现在两个 run 里，并行回放的先后不确定，
      // 最终内容就取决于谁先写完——撤销必须是可复现的。
      const results: RunRevertResult[] = [];
      for (const runId of ids) results.push(await client.revertRun(runId));
      setTarget(results.map((result) => result.undoRunId));
      setStep({ kind: "done", results });
    } catch (error) {
      setStep({ kind: "error", detail: errorText(error) });
    }
  };

  if (runIds.length === 0) return null;

  if (step.kind === "idle" || step.kind === "error") {
    return (
      <div className="run-revert" data-testid="run-revert-box">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          data-testid="run-revert"
          onClick={() => {
            setTarget([...runIds]);
            void preview([...runIds]);
          }}
        >
          {label}
        </button>
        {step.kind === "error" ? (
          <span className="run-revert__error" role="alert" data-testid="run-revert-error">
            {step.detail}
          </span>
        ) : null}
      </div>
    );
  }

  if (step.kind === "previewing" || step.kind === "reverting") {
    return (
      <div className="run-revert" data-testid="run-revert-box">
        <span className="run-revert__note" role="status" data-testid="run-revert-busy">
          {step.kind === "previewing" ? "正在读这一轮改了哪些文件…" : "正在撤销…"}
        </span>
      </div>
    );
  }

  if (step.kind === "confirm") {
    const counts = countActions(step.previews);
    const files = step.previews.flatMap((item) => item.files);
    return (
      <div className="run-revert run-revert--confirm" data-testid="run-revert-box" role="group" aria-label={label}>
        <p className="run-revert__note">
          {counts.restore + counts.remove === 0
            ? "这一轮改的东西都撤不回来（见下面），撤销不会动它们。"
            : `会恢复 ${counts.restore} 个文件${counts.remove === 0 ? "" : `，删掉 ${counts.remove} 个这一轮新建的`}。`}
        </p>
        <ul className="run-revert__files" data-testid="run-revert-files">
          {files.map((file) => (
            <li className={`run-revert__file run-revert__file--${file.action}`} key={`${file.action}:${file.path}`}>
              <span className="run-revert__action">{ACTION_LABEL[file.action]}</span>
              <code className="run-revert__path" title={file.path}>
                {file.path}
              </code>
            </li>
          ))}
        </ul>
        {/* 撤不回来的必须单独说清：折进"部分失败"里，用户会以为全都回去了 */}
        {counts.skip > 0 ? (
          /* 用冒号而不是括号套括号：「（这类内容没有备份（目录））」读起来比报错还费劲 */
          <p className="run-revert__warn" data-testid="run-revert-skip">
            有 {counts.skip} 个撤不回来：
            {step.previews
              .flatMap((item) => item.files)
              .filter((file) => file.action === "skip")
              .map((file) => file.reason ?? "原因不明")
              .join("；")}
            。撤销不会碰它们。
          </p>
        ) : null}
        <div className="run-revert__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="run-revert-cancel"
            onClick={() => setStep({ kind: "idle" })}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn--sm"
            data-testid="run-revert-confirm"
            onClick={() => void revert(target)}
          >
            确认撤销
          </button>
        </div>
      </div>
    );
  }

  // done：恢复了几个、删了几个、哪几个没成——三件事分开说
  const restored = totalOf(step.results, "restored");
  const removed = totalOf(step.results, "removed");
  const failures = failuresOf(step.results);
  return (
    <div className="run-revert run-revert--done" data-testid="run-revert-box">
      <p className="run-revert__note" role="status" data-testid="run-revert-result">
        {restored + removed === 0
          ? "没有文件被恢复——它们撤不回来（原因见下）。"
          : `已恢复 ${restored} 个文件${removed === 0 ? "" : `，删掉 ${removed} 个新建的`}。`}
      </p>
      {failures.length === 0 ? null : (
        <ul className="run-revert__files" data-testid="run-revert-failures">
          {failures.map((failure) => (
            <li className="run-revert__file run-revert__file--skip" key={failure.path}>
              <span className="run-revert__action">没撤成</span>
              <code className="run-revert__path" title={failure.path}>
                {failure.path}
              </code>
              <span className="run-revert__reason">{failure.reason}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="run-revert__actions">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          data-testid="run-revert-undo"
          onClick={() => void revert(target)}
        >
          撤销这次撤销
        </button>
      </div>
    </div>
  );
}
