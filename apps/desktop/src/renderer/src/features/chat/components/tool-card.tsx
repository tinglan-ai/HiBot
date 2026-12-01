import { useState } from "react";
// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import { toolActionLabel } from "@hibot/protocol/pure";
import { type ToolCard, humanArgs } from "../../../state/chat.js";
import { type HibotClient } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { RunRevert } from "./run-revert.js";
import {
  ToolCommandIcon,
  ToolReadIcon,
  ToolRequestIcon,
  ToolSearchIcon,
  ToolWriteIcon,
} from "../../../components/ui/icons.js";

const STATUS_LABEL: Record<ToolCard["status"], string> = {
  running: "运行中",
  ok: "完成",
  error: "失败",
  denied: "已拒绝",
};

/** 工具族。图标只认族，界面不随工具数量增长而变厚 */
type ToolKind = "read" | "write" | "command" | "search" | "request";

/**
 * 工具 → 族（只用来选图标，不决定动词）。
 *
 * 动词走 protocol 的 toolActionLabel：审批卡标题和工具卡标题本来各写一份词表，
 * 结果同一件事在两个地方叫两个名字（审批卡写 delete_path、卡片写「删除」），
 * 用户得先学会两套黑话。词表只有一份，这里只留"长什么样"。
 *
 * 为什么族不跟着动词走：delete_path 和 write_file 同属"写"这一族（都在改磁盘），
 * 共用一枚图标就够；「删」和「写」的分界在标题的动词里，那部分归词表管。
 * 没登记的（插件/自定义工具）落进 request，给通用图标，不猜。
 */
const TOOL_KIND: Record<string, ToolKind> = {
  read_file: "read",
  list_dir: "read",
  read_process_output: "read",
  write_file: "write",
  edit_file: "write",
  delete_path: "write",
  run_command: "command",
  kill_process: "command",
  search_files: "search",
  request_tools: "request",
  // 看屏幕的两个和读文件是同一类"只是看一眼"：给读族图标。
  // 落到 DEFAULT_KIND（request）是用"申请工具"那枚徽标，会让人以为它要改什么。
  list_windows: "read",
  read_ui_tree: "read",
  // 动手的两个用"写"族：它们改的是别的应用的状态，不是读
  invoke_ui_element: "write",
  set_ui_value: "write",
  send_hotkey: "command",
  window_control: "command",
};

const TOOL_ICON: Record<ToolKind, () => React.JSX.Element> = {
  read: ToolReadIcon,
  write: ToolWriteIcon,
  command: ToolCommandIcon,
  search: ToolSearchIcon,
  request: ToolRequestIcon,
};

const DEFAULT_KIND: ToolKind = "request";

/**
 * 长输出的折叠线。
 *
 * 一次 read_file / 命令输出几十行很常见，整段摊开会把消息流撑成一屏日志，
 * 上面的对话再也翻不回去。先给 20 行够看清"它做了什么"，剩下的按需展开。
 * 30 行以下不折：折一个本来就放得下的块，等于多点一次才能读完。
 */
const FOLD_OVER_LINES = 30;
const FOLD_HEAD_LINES = 20;

/**
 * 会话里的工具卡。
 *
 * 一张卡回答三件事：它做了什么（动作 + 目标）、现在到哪一步（状态胶囊）、
 * 结果是什么（输出块，可复制）。参数默认折起来——它们是给"要核对"的人看的，
 * 不是给每个人每次都读一遍的。
 */
export function ToolCardView({
  card,
  client,
}: {
  card: ToolCard;
  /**
   * 宿主客户端。只有它且这一轮确实有可撤销的改动时，卡片底部才出「撤销这一轮」——
   * 不给 client 的调用方（单测静态渲染）就只是没有那颗按钮，别的什么都不变。
   */
  client?: HibotClient;
}): React.JSX.Element {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [expanded, setExpanded] = useState(false);
  const kind = TOOL_KIND[card.toolName] ?? DEFAULT_KIND;
  const Icon = TOOL_ICON[kind];
  const action = toolActionLabel(card.toolName);
  const target = card.argsPreview === "" ? "" : humanArgs(card.argsPreview);
  const state: "running" | "success" | "failure" | "pending" =
    card.status === "running" ? "running" : card.status === "ok" ? "success" : card.status === "error" ? "failure" : "pending";

  const copy = (): void => {
    if (card.summary === undefined) return;
    // 失败要说出来：剪贴板权限被拒时静默不做事，用户会以为复制成功了
    void copyText(card.summary).then((ok) => setCopied(ok ? "copied" : "failed"));
  };

  // 尾部的空行不算"一行"：否则「共 41 行」里那一行是看不见的，用户会以为少给了内容
  const outputLines = card.summary === undefined ? [] : card.summary.replace(/\n+$/, "").split("\n");
  // 运行中不折：这时输出还在长，折叠按钮会在用户眼前反复改数字
  const foldable = card.status !== "running" && outputLines.length > FOLD_OVER_LINES;
  const shownOutput = foldable && !expanded ? outputLines.slice(0, FOLD_HEAD_LINES) : outputLines;

  return (
    <div
      className={`tool tool--${card.status} tool--${kind}`}
      data-testid="tool-card"
      data-state={state}
      data-tool-kind={kind}
      title={card.toolName}
    >
      <div className="tool__head">
        <span className="tool__icon" aria-hidden="true">
          <Icon />
        </span>
        <span className="tool__title">
          {action}
          {target === "" ? null : (
            <>
              <span aria-hidden="true"> · </span>
              <code className="tool__target" title={target}>
                {target}
              </code>
            </>
          )}
        </span>
        <span className="tool__status">{STATUS_LABEL[card.status]}</span>
      </div>
      {card.argsPreview === "" ? null : (
        <details className="tool__args">
          <summary>
            看看参数 · <code className="tool__name">{card.toolName}</code>
          </summary>
          <pre>{humanArgs(card.argsPreview)}</pre>
        </details>
      )}
      {card.summary === undefined ? null : (
        <div className="tool__output">
          <div className="tool__output-head">
            {foldable ? (
              /* 折叠入口和"复制"同一行：两者都是"对这段输出做什么"，分成两处反而要多找 */
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setExpanded((on) => !on)}
                aria-expanded={expanded}
                data-testid="tool-output-toggle"
              >
                {expanded ? "收起" : `展开全部（共 ${outputLines.length} 行）`}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={copy}
              aria-label="复制输出"
              data-testid="tool-copy"
            >
              {/* 反馈写在按钮上：另起一个「已复制」小标签会和「复制」并排出现，
                  看起来像两个按钮，用户会去点那个不能点的 */}
              {copied === "copied" ? "已复制" : "复制"}
            </button>
            {copied === "failed" ? (
              <span className="tool__copy-status tool__copy-status--bad" role="status" data-testid="tool-copy-status">
                复制失败
              </span>
            ) : null}
          </div>
          {/* 折过的输出不再叠内部滚动条：否则「共 40 行」旁边只看得到 11 行，
              两种藏法叠在一起，用户既数不清也不知道该滚还是该点 */}
          <pre className={`tool__summary${foldable ? " tool__summary--fold" : ""}`}>
            {shownOutput.join("\n")}
          </pre>
        </div>
      )}
      {/*
        撤销入口挂在卡片里而不是消息上：用户看到的是"这一步改了文件"，撤销的念头也在这里。
        revertable 由宿主查库得出（这一轮确实记过快照），界面不自己猜。
      */}
      {client === undefined || card.revertable !== true || card.runId === undefined ? null : (
        <RunRevert client={client} runIds={[card.runId]} label="撤销这一轮" />
      )}
    </div>
  );
}
