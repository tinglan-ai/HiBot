import { useState } from "react";
import type {
  AgentSummary,
} from "@hibot/protocol";
import { formatArchivedAt } from "../../../lib/time.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { DelayedSkeleton, ErrorState } from "../../../components/feedback.js";
import { BotAvatar } from "./bot-avatar.js";

/**
 * 「已归档」弹层。
 *
 * 归档是软删，所以这里不是回收站：不提供"永久删除"，只有"请回来"。
 * 名字撞车时宿主会回 409，把那句话原样显示出来——要不要改名只有用户知道。
 */
export function ArchivedPanel({
  agents,
  loading = false,
  loadError = null,
  onRetry,
  onClose,
  onRestore,
}: {
  agents: AgentSummary[];
  /**
   * 还没成功拉到过一次归档列表。
   *
   * 不用"此刻在请求"：左栏那个「已归档（N）」的数字与面板共用一份数据，
   * 用后者会让面板每次刷新都闪一下骨架。
   */
  loading?: boolean;
  /** 拉取失败的原因。有它就不能把空数组画成「还没有归档的 Bot」 */
  loadError?: string | null;
  /** 错误态里的重试：真的重新拉一次列表 */
  onRetry?: () => Promise<void>;
  onClose: () => void;
  /** 成功返回 null，失败返回给用户看的人话；错误留在面板里而不是全局 toast */
  onRestore: (agentId: string) => Promise<string | null>;
}): React.JSX.Element {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 重试按钮的"重试中…"：连点两次会发两个一样的请求 */
  const [retrying, setRetrying] = useState(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const now = Date.now();

  /**
   * 错误态里的重试。
   *
   * 等一次真实的请求再解锁：立刻解锁等于"点了没反应"，用户会以为重试没用。
   */
  async function retry(): Promise<void> {
    if (onRetry === undefined) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  }

  async function restore(agentId: string): Promise<void> {
    setBusyId(agentId);
    const failure = await onRestore(agentId);
    setBusyId(null);
    // 成功就把面板收掉：左栏已经能看到它回来了，面板再压在上面只是挡路
    if (failure === null) onClose();
    else setError(failure);
  }

  return (
    <div className="settings" data-testid="archived-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--archived"
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-title"
        data-testid="archived-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="archived-title">
          已归档
        </h2>
        <p className="settings__intro">归档只是收起来，聊天记录一条没少。恢复之后接着聊。</p>

        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="archived-error">
            {error}
          </div>
        )}

        {/*
          四种状态分开（HIB-153）：拉取中 / 拉取失败 / 真的没有 / 有内容。
          以前空数组一律画成「还没有归档的 Bot」——归档列表接口失败时，
          这句话是在骗人：Bot 确实归档了，只是这次没读到。
        */}
        {loadError === null ? null : (
          <ErrorState
            title="没能读到已归档的 Bot"
            detail={loadError}
            onRetry={onRetry === undefined ? undefined : () => void retry()}
            retrying={retrying}
            testId="archived-load-error"
            retryTestId="archived-load-retry"
          />
        )}

        {loadError !== null && agents.length === 0 ? null : loading && agents.length === 0 ? (
          <DelayedSkeleton lines={3} label="正在读取已归档的 Bot" testId="archived-skeleton" />
        ) : agents.length === 0 ? (
          <p className="panel__empty">还没有归档的 Bot。归档后它的聊天记录会留着，随时能请回来。</p>
        ) : (
          <ul className="panel__list">
            {agents.map((agent) => (
              <li className="archived" data-testid="archived-item" key={agent.id}>
                <BotAvatar agent={agent} size={20} />
                <span className="archived__name">{agent.name}</span>
                <span className="archived__meta">{formatArchivedAt(agent.archivedAt ?? null, now)}</span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void restore(agent.id)}
                  disabled={busyId === agent.id}
                  data-testid="archived-restore"
                >
                  {busyId === agent.id ? "恢复中…" : "恢复"}
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
