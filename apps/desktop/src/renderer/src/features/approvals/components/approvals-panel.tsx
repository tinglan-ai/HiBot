import { useCallback, useEffect, useState } from "react";
import type {
  ApprovalSummary,
  GrantSummary,
} from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import {
  approvalStatusLabel,
  approvalStatusTone,
  formatDecidedAt,
  isDecided,
} from "../../../lib/approvals.js";
import { formatGrantExpiry } from "../../../lib/time.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";

/** 一次拉多少条已处理审批。50 条足够翻"上周它想动我什么"，再多面板自己就要滚很久 */
const APPROVAL_HISTORY_LIMIT = 50;

const GRANT_SCOPE_LABEL: Record<GrantSummary["grantScope"], string> = {
  exact_args: "这一组参数",
  command_text: "这条命令",
  path: "这个路径",
  host: "这个域名",
};

/** 两个页签。待处理是"现在有几件事等我"，已处理是"过去它想干什么、我怎么答的" */
type ApprovalTab = "pending" | "history";

/**
 * 「需要你」面板：跨会话的待审批 + 已处理的历史 + 已记住的授权。
 *
 * 为什么需要它：审批卡只出现在当前会话底部，切到别的 Bot 就看不见了；
 * 而"总是允许"批准过什么、上周拒过什么，用户此前完全查不到。
 * 历史在这里现拉而不走 App 的 refreshApprovals：它只在面板打开时才有用，
 * 没必要让每次 SSE 事件都多打一个接口。
 */
export function ApprovalsPanel({
  client,
  pending,
  grants,
  actionError,
  onClose,
  onDecide,
  onRevoke,
}: {
  client: HibotClient;
  pending: ApprovalSummary[];
  grants: GrantSummary[];
  /** 面板内操作的错误（审批失败/撤销失败）：必须显示在面板里，别被遮罩挡在外面 */
  actionError?: string | null;
  onClose: () => void;
  onDecide: (id: string, decision: "once" | "always" | "deny") => void;
  onRevoke: (fingerprint: string) => void;
}): React.JSX.Element {
  const [tab, setTab] = useState<ApprovalTab>("pending");
  // null = 还没拉到。拉到之前页签上写「…」而不是 0：写 0 是在说假话
  const [history, setHistory] = useState<ApprovalSummary[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  const loadHistory = useCallback(async () => {
    try {
      setHistory(await client.listApprovalHistory(APPROVAL_HISTORY_LIMIT));
      setHistoryError(null);
    } catch (error) {
      setHistoryError(errorText(error));
    }
  }, [client]);

  // 打开面板就拉一次：两个页签上的数字要同时是对的，等切过去才拉会让「已处理」先显示空
  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // 切回「已处理」再拉一次：刚在待办里点掉的那几条，处理结果应该马上能查到
  useEffect(() => {
    if (tab === "history") void loadHistory();
  }, [tab, loadHistory]);

  return (
    <div className="settings" data-testid="approvals-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--approvals"
        role="dialog"
        aria-modal="true"
        aria-labelledby="approvals-title"
        data-testid="approvals-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="approvals-title">
          需要你
        </h2>

        {/*
          用 aria-pressed 的切换按钮，不用 role="tab"：真 tab 模式要配方向键与 roving tabindex，
          半套 ARIA 比不用更难用。两个按钮本来就是一次"看哪一份列表"的选择，读屏念成"按下/未按下"够了。
        */}
        {actionError ? (
          <div className="settings__status settings__status--bad" role="alert" data-testid="approvals-action-error">
            {actionError}
          </div>
        ) : null}

        <div className="approvals-tabs" role="group" aria-label="审批列表">
          <button
            type="button"
            aria-pressed={tab === "pending"}
            className={`approvals-tab${tab === "pending" ? " approvals-tab--active" : ""}`}
            onClick={() => setTab("pending")}
            data-testid="approvals-tab-pending"
          >
            待处理
            <span className="approvals-tab__count">{pending.length}</span>
          </button>
          <button
            type="button"
            aria-pressed={tab === "history"}
            className={`approvals-tab${tab === "history" ? " approvals-tab--active" : ""}`}
            onClick={() => setTab("history")}
            data-testid="approvals-tab-history"
          >
            已处理
            {/* 还没拉到就写省略号：这时候写 0，用户会以为真的没有历史 */}
            <span className="approvals-tab__count">{history === null ? "…" : history.length}</span>
          </button>
        </div>

        {tab === "pending" ? (
          <section data-testid="approvals-pending" aria-label="待处理">
            {pending.length === 0 ? (
              <p className="panel__empty">没有需要你决定的事。</p>
            ) : (
              <ul className="panel__list">
                {pending.map((item) => (
                  <li className="pending" data-testid="pending-item" key={item.id}>
                    {/*
                      挂起 ≠ 正在跑：重启后这个回合停住了，用户点下去会从断点接着跑。
                      不标出来的话，用户会以为"它还在那儿干活"，其实什么都没发生。
                    */}
                    {item.status === "suspended" ? (
                      <span className="pending__suspended" data-testid="pending-suspended">
                        已挂起 · 回合停在这里，决定后接着跑
                      </span>
                    ) : null}
                    <div className="pending__desc">{item.description}</div>
                    <div className="pending__reason">{item.reason}</div>
                    {item.argsPreview ? (
                      <details className="pending__args">
                        <summary>看看参数</summary>
                        <pre>{item.argsPreview}</pre>
                      </details>
                    ) : null}
                    <div className="pending__actions">
                      <button
                        className="btn btn--ghost btn--sm"
                        data-testid="pending-deny"
                        onClick={() => onDecide(item.id, "deny")}
                      >
                        拒绝
                      </button>
                      <button
                        className="btn btn--ghost btn--sm"
                        data-testid="pending-once"
                        onClick={() => onDecide(item.id, "once")}
                      >
                        允许这一次
                      </button>
                      {item.grantScope === null ? null : (
                        <button
                          className="btn btn--sm"
                          data-testid="pending-always"
                          onClick={() => onDecide(item.id, "always")}
                        >
                          总是允许
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : (
          <section data-testid="approvals-history" aria-label="已处理">
            {historyError === null ? null : <p className="panel__empty">{historyError}</p>}
            {history !== null && history.length === 0 && historyError === null ? (
              <p className="panel__empty">
                还没有处理过的审批。批准或拒绝之后，这里能查到是哪个 Bot 想做什么。
              </p>
            ) : null}
            {history !== null && history.length > 0 ? (
              <ul className="panel__list">
                {history.map((item) => (
                  <ApprovalHistoryItem item={item} key={item.id} />
                ))}
              </ul>
            ) : null}
          </section>
        )}

        <section data-testid="approvals-grants">
          <h3 className="panel__section">已记住的授权（{grants.length}）</h3>
          {grants.length === 0 ? (
            <p className="panel__empty">还没有记住任何授权。批准时选「总是允许」才会出现在这里。</p>
          ) : (
            <ul className="panel__list">
              {grants.map((grant) => (
                <li className="grant" data-testid="grant-item" key={grant.fingerprint}>
                  <div className="grant__head">
                    <code className="grant__tool">{grant.toolName}</code>
                    <span className="grant__scope">{GRANT_SCOPE_LABEL[grant.grantScope]}</span>
                    <span className="grant__expiry">{formatGrantExpiry(grant.expiresAt, Date.now())}</span>
                  </div>
                  <div className="grant__desc">{grant.description}</div>
                  <button
                    className="btn btn--ghost btn--sm"
                    data-testid="grant-revoke"
                    onClick={() => onRevoke(grant.fingerprint)}
                  >
                    撤销
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 一条已处理的审批。
 *
 * 「哪个 Bot」是这张卡的重点：历史是跨会话的，只看到"运行命令：rmdir"想不起是谁要干的。
 * Bot 被删了就直说"已删除的 Bot"，不编造名字。
 */
function ApprovalHistoryItem({ item }: { item: ApprovalSummary }): React.JSX.Element | null {
  // 宿主的历史接口只返回终态；旧宿主万一混进待处理，这里静默跳过而不是显示一个空徽标
  if (!isDecided(item.status)) return null;
  const status = item.status;

  return (
    <li className="history" data-testid="history-item">
      <div className="history__head">
        <span
          className={`history-status history-status--${approvalStatusTone(status)}`}
          data-testid="history-status"
        >
          {approvalStatusLabel(status)}
        </span>
        <span className="history__time">{formatDecidedAt(item.decidedAt, Date.now())}</span>
        <span className="history__bot">{item.agentName || "已删除的 Bot"}</span>
      </div>
      <div className="history__desc">{item.description}</div>
      <div className="history__reason">{item.reason}</div>
      {item.argsPreview ? (
        <details className="history__args">
          <summary>看看参数</summary>
          <pre>{item.argsPreview}</pre>
        </details>
      ) : null}
    </li>
  );
}
