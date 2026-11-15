import { briefError } from "../../../lib/error.js";

/**
 * 内联错误条。
 *
 * 不是 toast：失败的那句话与已产出的内容都还在消息流里，用户要能就地决定
 * "再试一次"还是"算了，先干别的"。toast 会自动消失，按钮也会跟着消失。
 */
export function ErrorBar({
  error,
  retryLabel,
  retrying,
  onRetry,
  onClose,
}: {
  error: string;
  /** null = 这次失败没有可重试的动作（例如加载历史失败、已有回复的 409） */
  retryLabel: string | null;
  retrying: boolean;
  onRetry: () => void;
  onClose: () => void;
}): React.JSX.Element {
  return (
    <div className="error" role="alert" data-testid="error-bar">
      <span className="error__text" data-testid="error-text">
        {briefError(error)}
      </span>
      <div className="error__actions">
        {retryLabel !== null ? (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={onRetry}
            disabled={retrying}
            data-testid="error-retry"
          >
            {retrying ? "重试中…" : retryLabel}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onClose}
          data-testid="error-close"
          aria-label="关闭错误提示"
        >
          关闭
        </button>
      </div>
    </div>
  );
}
