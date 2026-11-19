// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import { BUDGET_BLOCKED_MARKER } from "@hibot/protocol/pure";
import { briefError } from "../../../lib/error.js";

/**
 * 被额度拦住时，把用户带到"能改上限的地方"。
 *
 * ponytail: 点的是顶栏那颗「设置」按钮（testid 是既有契约，不会被人随手改掉），
 * 等价于用户自己点一下。一条更干净的路是从 App 传 onOpenSettings 进来，但 App.tsx
 * 这一轮被三条支线共用、不进改动范围；等下一轮把回调提成 props，这三行就可以删。
 */
function openSettings(): void {
  const trigger =
    typeof document === "undefined"
      ? null
      : document.querySelector<HTMLElement>('[data-testid="open-settings"]');
  trigger?.click();
}

/**
 * 内联错误条。
 *
 * 不是 toast：失败的那句话与已产出的内容都还在消息流里，用户要能就地决定
 * "再试一次"还是"算了，先干别的"。toast 会自动消失，按钮也会跟着消失。
 *
 * 排成"图标 + 原因"一行、"动作"一行：原因常常是一条很长的网关报错，
 * 和按钮挤在同一行时按钮会被压成竖排字，正是最需要点它的时候点不准。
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
  /**
   * 额度用完是**用户自己设的闸**，不是故障：只给"重新生成"等于让他反复撞同一堵墙。
   * 认出这一类错误就多给一个「去调高」，那才是唯一能解决问题的那一下。
   */
  const budgetBlocked = error.includes(BUDGET_BLOCKED_MARKER);
  return (
    <div className="error" role="alert" data-testid="error-bar">
      {/* 感叹号画成图形而不是 emoji：emoji 在不同系统上大小不一，会和文字的基线对不齐 */}
      <span className="error__icon" aria-hidden="true">
        !
      </span>
      <span className="error__text" data-testid="error-text">
        {briefError(error)}
      </span>
      <div className="error__actions">
        {budgetBlocked ? (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={openSettings}
            data-testid="error-budget-limit"
          >
            去调高
          </button>
        ) : null}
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
