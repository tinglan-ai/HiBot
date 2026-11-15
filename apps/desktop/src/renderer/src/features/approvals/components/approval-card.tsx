import { type ApprovalView } from "../../../lib/client.js";

/**
 * 审批卡。这是产品的"闸门"：没有它，工具就等于把用户的电脑交出去。
 * 三类不显示"总是允许"：递归删除、系统目录、密钥读取（grantScope 为 null）。
 */
export function ApprovalCard({
  approval,
  onDecide,
}: {
  approval: ApprovalView;
  onDecide: (id: string, decision: "once" | "always" | "deny") => void;
}): React.JSX.Element {
  return (
    <div className="approval" data-testid="approval-card">
      <div className="approval__head">
        <span className="approval__dot" aria-hidden="true" />
        需要你确认
      </div>
      <div className="approval__desc">{approval.description}</div>
      <div className="approval__reason">{approval.reason}</div>
      {approval.argsPreview ? (
        <details className="approval__args">
          <summary>看看参数</summary>
          <pre>{approval.argsPreview}</pre>
        </details>
      ) : null}
      <div className="approval__actions">
        <button
          className="btn btn--ghost"
          data-testid="approval-deny"
          onClick={() => onDecide(approval.id, "deny")}
        >
          拒绝
        </button>
        <button
          className="btn btn--ghost"
          data-testid="approval-once"
          onClick={() => onDecide(approval.id, "once")}
        >
          允许这一次
        </button>
        {approval.grantScope ? (
          <button
            className="btn"
            data-testid="approval-always"
            onClick={() => onDecide(approval.id, "always")}
          >
            总是允许
          </button>
        ) : null}
      </div>
    </div>
  );
}
