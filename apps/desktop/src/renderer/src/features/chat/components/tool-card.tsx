import { useState } from "react";
import { type ToolCard, humanArgs } from "../../../state/chat.js";
import { copyText } from "../../../lib/clipboard.js";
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
 * 工具 → 图纸与动词。
 *
 * 为什么不让动词跟着族走：delete_path 属于"写"这一族（它就是在改磁盘），
 * 但标题写「写文件 · build」是在骗人——用户点开卡片是来核对"它要删什么"的。
 * 没登记的（插件/自定义工具）落进 default，给通用动词，不猜。
 */
const TOOL_META: Record<string, { kind: ToolKind; action: string }> = {
  read_file: { kind: "read", action: "读文件" },
  list_dir: { kind: "read", action: "看目录" },
  read_process_output: { kind: "read", action: "读输出" },
  write_file: { kind: "write", action: "写文件" },
  edit_file: { kind: "write", action: "改文件" },
  delete_path: { kind: "write", action: "删除" },
  run_command: { kind: "command", action: "运行命令" },
  kill_process: { kind: "command", action: "结束进程" },
  search_files: { kind: "search", action: "搜索文件" },
  request_tools: { kind: "request", action: "申请工具" },
};

const TOOL_ICON: Record<ToolKind, () => React.JSX.Element> = {
  read: ToolReadIcon,
  write: ToolWriteIcon,
  command: ToolCommandIcon,
  search: ToolSearchIcon,
  request: ToolRequestIcon,
};

const DEFAULT_META = { kind: "request" as ToolKind, action: "调用工具" };

/**
 * 会话里的工具卡。
 *
 * 一张卡回答三件事：它做了什么（动作 + 目标）、现在到哪一步（状态胶囊）、
 * 结果是什么（输出块，可复制）。参数默认折起来——它们是给"要核对"的人看的，
 * 不是给每个人每次都读一遍的。
 */
export function ToolCardView({ card }: { card: ToolCard }): React.JSX.Element {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const meta = TOOL_META[card.toolName] ?? DEFAULT_META;
  const Icon = TOOL_ICON[meta.kind];
  const target = card.argsPreview === "" ? "" : humanArgs(card.argsPreview);

  const copy = (): void => {
    if (card.summary === undefined) return;
    // 失败要说出来：剪贴板权限被拒时静默不做事，用户会以为复制成功了
    void copyText(card.summary).then((ok) => setCopied(ok ? "copied" : "failed"));
  };

  return (
    <div
      className={`tool tool--${card.status} tool--${meta.kind}`}
      data-testid="tool-card"
      data-tool-kind={meta.kind}
      title={card.toolName}
    >
      <div className="tool__head">
        <span className="tool__icon" aria-hidden="true">
          <Icon />
        </span>
        <span className="tool__title">
          {meta.action}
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
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={copy}
              aria-label="复制输出"
              data-testid="tool-copy"
            >
              复制
            </button>
            {copied === "idle" ? null : (
              <span
                className={`tool__copy-status${copied === "failed" ? " tool__copy-status--bad" : ""}`}
                role="status"
                data-testid="tool-copy-status"
              >
                {copied === "copied" ? "已复制" : "复制失败"}
              </span>
            )}
          </div>
          <pre className="tool__summary">{card.summary}</pre>
        </div>
      )}
    </div>
  );
}
