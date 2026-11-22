import { useCallback, useEffect, useState } from "react";
import type {
  AgentSummary,
} from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { DelayedSkeleton, ErrorState } from "../../../components/feedback.js";
import { BotAvatar } from "../../bots/components/bot-avatar.js";

/**
 * 新建群聊。
 *
 * 群聊是"一队同事在一个话题里"：你发一句话，参与者依次各自回。
 * 一个人不叫群聊，所以至少要再选一位；只剩一个 Bot 时按钮直接禁用，
 * 不给用户一个点完才告诉他"不行"的按钮。
 *
 * 候选名单在这里自己读，不用主界面那份：这份名单决定"能拉谁进群"，
 * 打开时现读一次才看得见刚在别处新建的同事。更要紧的是失败——拿外面那份列表时，
 * 读失败会被画成"现在只有这一个 Bot"（用户以为自己的同事都没了），
 * 而自己读就有地方说"没读到同事"并给重试。
 */
export function GroupCreateModal({
  client,
  currentAgent,
  onClose,
  onCreate,
}: {
  client: HibotClient;
  currentAgent: AgentSummary;
  onClose: () => void;
  /** 参与者（不含主 Bot）与群名。失败会抛，弹层负责显示人话 */
  onCreate: (participantIds: string[], title: string) => Promise<void>;
}): React.JSX.Element {
  const [selected, setSelected] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // null = 还没读到。空数组是"确实只读到你自己"，两者不能混
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [membersLoading, setMembersLoading] = useState(true);
  const dialogRef = useDialogFocus<HTMLDivElement>(() => {
    if (!busy) onClose();
  });

  /** 读同事名单。抽出来是为了让「重试」走同一条路径：两处读法迟早各说各话 */
  const loadMembers = useCallback(async (): Promise<void> => {
    setMembersLoading(true);
    setMembersError(null);
    try {
      setAgents(await client.listAgents());
    } catch (err) {
      setMembersError(errorText(err));
    } finally {
      setMembersLoading(false);
    }
  }, [client]);

  // 打开就读：候选名单是这一屏的全部内容，晚一步读到就等于空着一屏
  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  // 主 Bot 不进候选：它一定在群里，多一个勾选框只会让人以为可以不选自己
  const candidates = (agents ?? []).filter((a) => a.id !== currentAgent.id);
  const chosen = [currentAgent, ...candidates.filter((a) => selected.includes(a.id))];
  const fallbackTitle = Array.from(`群聊 · ${chosen.map((a) => a.name).join("、")}`).slice(0, 100).join("");
  const canCreate = selected.length > 0 && !busy;
  /** 只有一个 Bot 时按钮为什么点不了。同一句话同时给可见提示与悬停说明，不各写一遍 */
  const needTwoHint = "至少要两位同事才能建群。";
  /** 名单真读到了、而且确实没有别人：这才轮到"空态"，不能在读失败时用 */
  const almostEmpty = agents !== null && membersError === null && candidates.length === 0;

  function toggle(id: string): void {
    setSelected((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  }

  async function submit(): Promise<void> {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(selected, title.trim() === "" ? fallbackTitle : title.trim());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="settings"
      data-testid="group-backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="group-title"
        data-testid="group-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="group-title">
          新建群聊
        </h2>
        <p className="settings__intro">
          选几个同事一起聊。你发一条消息，他们会依次各自回复；每个人用自己的模型和权限。
        </p>

        <label className="settings__field">
          <span className="settings__label">群名（不填就用名字拼一个）</span>
          <input
            className="settings__input"
            value={title}
            maxLength={100}
            disabled={busy}
            placeholder={fallbackTitle}
            onChange={(event) => setTitle(event.target.value)}
            data-testid="group-title-input"
          />
        </label>

        <div className="group-members" data-testid="group-members">
          <div className="group-members__host">
            <BotAvatar agent={currentAgent} size={20} />
            <span>{currentAgent.name}</span>
            <span className="group-members__tag">当前对话的 Bot</span>
          </div>
          {/*
            四态（M2）：没读到 / 正在读 / 确实只有自己 / 有候选。
            "没读到"必须排在空态前面——把读失败画成「现在只有这一个 Bot」，
            用户会以为自己的同事全没了，而其实点一下重试就回来了。
          */}
          {membersError !== null ? (
            <ErrorState
              title="没能读到同事"
              detail={membersError}
              onRetry={() => void loadMembers()}
              retrying={membersLoading}
              testId="group-members-error"
              retryTestId="group-members-retry"
            />
          ) : agents === null ? (
            <DelayedSkeleton lines={3} label="正在读取同事" testId="group-members-skeleton" />
          ) : candidates.length === 0 ? (
            <p className="panel__empty">现在只有这一个 Bot。先在左栏新建一个，才能组群聊。</p>
          ) : (
            candidates.map((a) => (
              <label key={a.id} className="group-member">
                <input
                  type="checkbox"
                  checked={selected.includes(a.id)}
                  disabled={busy}
                  onChange={() => toggle(a.id)}
                  data-testid="group-member"
                />
                <BotAvatar agent={a} size={20} />
                <span>{a.name}</span>
              </label>
            ))
          )}
        </div>

        {almostEmpty ? (
          <p className="settings__hint" data-testid="group-need-two">
            {needTwoHint}
          </p>
        ) : null}

        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="group-error">
            {error}
          </div>
        )}

        <div className="settings__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void submit()}
            disabled={!canCreate}
            // 灰按钮自己说不出原因：把"至少要两位"挂在它身上，鼠标停上去就有解释
            title={almostEmpty ? needTwoHint : undefined}
            data-testid="group-create"
          >
            {busy ? "创建中…" : "创建群聊"}
          </button>
        </div>
      </div>
    </div>
  );
}
