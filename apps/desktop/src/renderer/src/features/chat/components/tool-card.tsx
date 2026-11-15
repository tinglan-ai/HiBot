import { type ToolCard, humanArgs } from "../../../state/chat.js";

const STATUS_LABEL: Record<ToolCard["status"], string> = {
  running: "运行中",
  ok: "完成",
  error: "失败",
  denied: "已拒绝",
};

export function ToolCardView({ card }: { card: ToolCard }): React.JSX.Element {
  return (
    <div className={`tool tool--${card.status}`} data-testid="tool-card">
      <div className="tool__head">
        <code className="tool__name">{card.toolName}</code>
        <span className="tool__status">{STATUS_LABEL[card.status]}</span>
      </div>
      {card.argsPreview ? <pre className="tool__args">{humanArgs(card.argsPreview)}</pre> : null}
      {card.summary ? <div className="tool__summary">{card.summary}</div> : null}
    </div>
  );
}
