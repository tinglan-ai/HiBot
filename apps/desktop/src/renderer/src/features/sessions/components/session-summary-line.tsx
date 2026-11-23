import "./session-summary-line.css";
import { sessionSummaryText } from "../session-summary.js";

/**
 * 会话行里那一行摘要。
 *
 * 最多两行、超出省略（见同目录的 .css），完整内容进 title：摘要最长 400 字，
 * 全铺开会把每一行会话撑成一堵墙，而列表是用来扫的。
 * 没有摘要时返回 null——老会话、还没聊够的会话都走这条路，行高与升级前一模一样。
 */
export function SessionSummaryLine({
  session,
}: {
  session: unknown;
}): React.JSX.Element | null {
  const text = sessionSummaryText(session);
  if (text === null) return null;
  return (
    <span className="session-row__summary" title={text} data-testid="session-summary-line">
      {text}
    </span>
  );
}
