import type {
  AgentSummary,
} from "@hibot/protocol";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { BotAvatar } from "./bot-avatar.js";

/**
 * 归档确认层。
 *
 * 不做"点一下就消失"：归档会让一个 Bot 从眼前消失，误触的代价是"我的 Bot 去哪了"。
 * 所以文案里必须写清记录还在、能恢复——用户会把它当成删除。
 */
export function ArchiveConfirm({
  agent,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  agent: AgentSummary;
  busy: boolean;
  /** 宿主拒绝时的人话（比如默认 Bot 不能归档）。留在弹层里，别甩到对话区 */
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onCancel);

  return (
    <div className="settings" data-testid="archive-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="archive-title"
        data-testid="archive-confirm"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="archive-title">
          归档「<BotAvatar agent={agent} size={20} /> {agent.name}」？
        </h2>
        <p className="settings__intro">它从左栏收起来，聊天记录保留，可在已归档里恢复。归档不是删除。</p>
        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="archive-error">
            {error}
          </div>
        )}
        <div className="settings__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={onCancel}
            disabled={busy}
            data-testid="archive-confirm-cancel"
          >
            取消
          </button>
          <button
            type="button"
            className="btn"
            onClick={onConfirm}
            disabled={busy}
            data-testid="archive-confirm-ok"
          >
            {busy ? "归档中…" : "归档"}
          </button>
        </div>
      </div>
    </div>
  );
}
