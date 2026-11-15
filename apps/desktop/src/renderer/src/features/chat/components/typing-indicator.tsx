import "./typing-indicator.css";

/**
 * 正在输入指示。
 *
 * 单独成组件、样式也跟着组件走：这个文件只被聊天区引用，
 * 不会和其它分支一起抢 styles.css 的修改权。
 */
export function TypingIndicator({ names }: { names: string[] }): React.JSX.Element | null {
  if (names.length === 0) return null;
  return (
    <li className="typing" role="status" aria-live="polite" data-testid="typing">
      <span className="typing__label">{names.join("、")} 正在输入…</span>
      <span className="typing__dots" aria-hidden="true">
        <span className="typing__dot" />
        <span className="typing__dot" />
        <span className="typing__dot" />
      </span>
    </li>
  );
}
