import { useState } from "react";
import type {
  AgentSummary,
} from "@hibot/protocol";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";

/**
 * 新建群聊。
 *
 * 群聊是"一队同事在一个话题里"：你发一句话，参与者依次各自回。
 * 一个人不叫群聊，所以至少要再选一位；只剩一个 Bot 时按钮直接禁用，
 * 不给用户一个点完才告诉他"不行"的按钮。
 */
export function GroupCreateModal({
  agents,
  currentAgent,
  onClose,
  onCreate,
}: {
  agents: AgentSummary[];
  currentAgent: AgentSummary;
  onClose: () => void;
  /** 参与者（不含主 Bot）与群名。失败会抛，弹层负责显示人话 */
  onCreate: (participantIds: string[], title: string) => Promise<void>;
}): React.JSX.Element {
  const [selected, setSelected] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(() => {
    if (!busy) onClose();
  });
  // 主 Bot 不进候选：它一定在群里，多一个勾选框只会让人以为可以不选自己
  const candidates = agents.filter((a) => a.id !== currentAgent.id);
  const chosen = [currentAgent, ...candidates.filter((a) => selected.includes(a.id))];
  const fallbackTitle = Array.from(`群聊 · ${chosen.map((a) => a.name).join("、")}`).slice(0, 100).join("");
  const canCreate = selected.length > 0 && !busy;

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
          <span>群名（不填就用名字拼一个）</span>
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
            <span className="group-members__emoji" aria-hidden="true">
              {currentAgent.emoji}
            </span>
            <span>{currentAgent.name}</span>
            <span className="group-members__tag">当前对话的 Bot</span>
          </div>
          {candidates.length === 0 ? (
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
                <span className="group-member__emoji" aria-hidden="true">
                  {a.emoji}
                </span>
                <span>{a.name}</span>
              </label>
            ))
          )}
        </div>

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
            data-testid="group-create"
          >
            {busy ? "创建中…" : "创建群聊"}
          </button>
        </div>
      </div>
    </div>
  );
}
