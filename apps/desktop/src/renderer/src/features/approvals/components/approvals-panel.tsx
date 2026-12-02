import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentSummary,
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
import { countLabel, countText, type CountState } from "../../../lib/count-label.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { DelayedSkeleton, EmptyState, ErrorState } from "../../../components/feedback.js";
import { BotAvatar } from "../../bots/components/bot-avatar.js";
import { ApprovalCard, ApprovalFacts } from "./approval-card.js";
import { ApprovalStack } from "./approval-stack.js";
import { groupApprovals } from "../lib/batch.js";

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
 * 「结论」筛选：批准把 once/always 合并成一档——用户此刻问的是"我同意了没有"。
 *
 * revoked 必须单独一档：它既不是"我同意了"（操作没执行），也不是拒绝。
 * 混进「批准」里，用户筛"批过什么"时会看到一堆其实没发生的事。
 */
type DecisionFilter = "all" | "approved" | "denied" | "expired" | "revoked";

/** 「时间」筛选：只有三档。再细下去是"日期选择器"，那不是这块面板要解决的问题 */
type TimeFilter = "all" | "today" | "week";

const DAY_MS = 24 * 60 * 60 * 1000;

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
  grantsError = null,
  grantsLoading = false,
  actionError,
  pendingError = null,
  pendingLoading = false,
  onRetryPending,
  offline = false,
  onClose,
  onDecide,
  onRevoke,
}: {
  client: HibotClient;
  pending: ApprovalSummary[];
  grants: GrantSummary[];
  /**
   * 已记住的授权这次没读到的原因。
   *
   * 与待办错误分开：授权是次要信息，不该让整个面板变错误态；但它也不能说假话——
   * 读失败时标题不带数字，正文不说「还没有记住任何授权」。
   */
  grantsError?: string | null;
  /** 已记住的授权还没成功拉到过：标题先不给数字（写 0 会让用户以为没有授权） */
  grantsLoading?: boolean;
  /** 面板内操作的错误（审批失败/撤销失败）：必须显示在面板里，别被遮罩挡在外面 */
  actionError?: string | null;
  /**
   * 待办列表拉取失败的原因。
   *
   * 与"确实没有待办"必须分开：以前这里拉不到就剩一个空数组，页签写着 0、
   * 正文写「暂无待办」——用户以为没人等他，而实际上审批还挂在库里。
   */
  pendingError?: string | null;
  /** 还没成功拉到过一次待办（首屏）：给骨架，别先画「暂无待办」 */
  pendingLoading?: boolean;
  /** 错误态里的重试：真的重新拉一次待办 */
  onRetryPending?: () => Promise<void>;
  /** 界面认为现在断线了：点批准不会生效，要在按之前就说清楚 */
  offline?: boolean;
  onClose: () => void;
  onDecide: (id: string, decision: "once" | "task" | "always" | "deny") => void;
  onRevoke: (fingerprint: string) => void;
}): React.JSX.Element {
  const [tab, setTab] = useState<ApprovalTab>("pending");
  // null = 还没拉到。拉到之前页签上写「…」而不是 0：写 0 是在说假话
  const [history, setHistory] = useState<ApprovalSummary[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  /** 审批历史只带 agentId/agentName，头像得自己补齐 */
  const [agents, setAgents] = useState<ReadonlyMap<string, AgentSummary>>(() => new Map());
  /**
   * 已处理页签的三项筛选（HIB-062）。
   *
   * 纯前端过滤：一次只拉 50 条历史，再打一个带查询参数的接口既多一次往返，
   * 又把"筛"这件事拆到了前后两端——两边的规则迟早会漂。
   */
  const [botFilter, setBotFilter] = useState("all");
  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter>("all");
  const [timeFilter, setTimeFilter] = useState<TimeFilter>("all");
  /** 待办错误态的重试按钮：等一次真实请求再解锁，防止连点发两次 */
  const [pendingRetrying, setPendingRetrying] = useState(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  /*
   * 页签上的计数只认状态，不认数字。
   *
   * 0 与"上次读到的旧值"都会替一次失败背书：前者像"确实没有"，后者像"刚刚还是这些"。
   * 两者都是假话，所以读失败时整块不渲染（错误框就在下面，不需要页签再复述一遍）。
   */
  const pendingCountState: CountState =
    pendingError !== null ? "error" : pendingLoading ? "loading" : "ok";
  const historyCountState: CountState =
    historyError !== null ? "error" : history === null ? "loading" : "ok";
  const pendingCount = countText(pending.length, pendingCountState);
  const historyCount = countText(history?.length ?? 0, historyCountState);
  /** 授权列表与待办同一个规矩：读失败或还没读到都不给数字。 */
  const grantsCountState: CountState =
    grantsError !== null ? "error" : grantsLoading ? "loading" : "ok";

  const retryPending = async (): Promise<void> => {
    if (onRetryPending === undefined) return;
    setPendingRetrying(true);
    try {
      await onRetryPending();
    } finally {
      setPendingRetrying(false);
    }
  };

  /*
   * 补一张 Bot 头像表。
   *
   * 历史是跨会话的，"哪个 Bot 想干的"全靠这张脸来认；拉失败就退回纯名字——
   * 头像是帮人回忆的，不是信息本身，不能因为它让整个列表报错。
   */
  useEffect(() => {
    let cancelled = false;
    void client
      .listAgents()
      .then((list) => {
        if (!cancelled) setAgents(new Map(list.map((agent) => [agent.id, agent])));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);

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

  /*
   * Bot 下拉的选项从数据里推，不查一遍全量 Bot 列表：
   * 历史里出现过谁，就只该能筛谁——列出一堆从没出现过的 Bot 只会筛出空白。
   */
  const botOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const item of history ?? []) {
      const value = item.agentId ?? "";
      if (!seen.has(value)) seen.set(value, item.agentName ?? "已删除的 Bot");
    }
    return [...seen].map(([value, label]) => ({ value, label }));
  }, [history]);

  const visibleHistory = useMemo(() => {
    const now = Date.now();
    return (history ?? []).filter(
      (item) =>
        (botFilter === "all" || (item.agentId ?? "") === botFilter) &&
        matchesDecision(item.status, decisionFilter) &&
        matchesTime(item.decidedAt, timeFilter, now),
    );
  }, [history, botFilter, decisionFilter, timeFilter]);

  const resetFilters = (): void => {
    setBotFilter("all");
    setDecisionFilter("all");
    setTimeFilter("all");
  };

  return (
    <div className="settings" data-testid="approvals-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--approvals dialog-shell"
        role="dialog"
        aria-modal="true"
        aria-labelledby="approvals-title"
        data-testid="approvals-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <div className="dialog-shell__head">
          <h2 className="settings__title" id="approvals-title">
            待你处理
          </h2>
          <button type="button" className="dialog-close" aria-label="关闭" onClick={onClose}>×</button>
          <div className="approvals-tabs" role="group" aria-label="审批列表">
            <button
              type="button"
              aria-pressed={tab === "pending"}
              className={`approvals-tab${tab === "pending" ? " approvals-tab--active" : ""}`}
              onClick={() => setTab("pending")}
              data-testid="approvals-tab-pending"
            >
              待处理
              {/* 读失败时不画计数：0 与旧值都在说"这里的事比实际少" */}
              {pendingCount === null ? null : <span className="approvals-tab__count">{pendingCount}</span>}
            </button>
            <button
              type="button"
              aria-pressed={tab === "history"}
              className={`approvals-tab${tab === "history" ? " approvals-tab--active" : ""}`}
              onClick={() => setTab("history")}
              data-testid="approvals-tab-history"
            >
              已处理
              {/* 还没拉到写省略号（写 0 会让人以为真的没有历史）；读失败整块不画 */}
              {historyCount === null ? null : <span className="approvals-tab__count">{historyCount}</span>}
            </button>
          </div>
        </div>
        <div className="dialog-shell__body">
        {actionError ? (
          <div className="settings__status settings__status--bad" role="alert" data-testid="approvals-action-error">
            {actionError}
          </div>
        ) : null}

        {/*
          断线时"点了不会有反应"必须先说。
          卡片上的按钮不改、也不禁用：禁用的按钮什么都不会说，用户只会再按三次。
        */}
        {offline && pending.length > 0 ? (
          <div className="settings__status settings__status--bad" role="status" data-testid="approvals-offline-note">
            现在没连上宿主，点头「批准」/「拒绝」暂时不会生效。等你看到顶上的黄条消失后再处理——
            这些事一件都不会丢。
          </div>
        ) : null}

        {tab === "pending" ? (
          <section data-testid="approvals-pending" aria-label="待处理">
            {/*
              四种状态分开（HIB-153）：拉取中 / 拉取失败 / 真的没有 / 有内容。
              失败优先于空态：这时说「暂无待办」是在骗人（宿主那边可能正等着）。
            */}
            {pendingError === null ? null : (
              <ErrorState
                title="没能读到待处理的事"
                detail={pendingError}
                onRetry={onRetryPending === undefined ? undefined : () => void retryPending()}
                retrying={pendingRetrying}
                testId="approvals-pending-error"
                retryTestId="approvals-pending-retry"
              />
            )}
            {pendingError !== null && pending.length === 0 ? null : pendingLoading &&
              pending.length === 0 ? (
              <DelayedSkeleton lines={3} label="正在读取待处理的事" testId="approvals-pending-skeleton" />
            ) : pending.length === 0 ? (
              /*
                空态给一句"下一步能干什么"（HIB-052）。
                只写「没有需要你决定的事」等于告诉用户"这儿现在没用"；
                补一句它平时为什么会出现，用户才知道这个面板不是坏了。
              */
              <EmptyState
                title="暂无待办"
                hint="没有需要你点头的事。等 Bot 要动你的文件或跑命令时，卡片会出现在这里，也会弹系统通知。"
                testId="approvals-empty"
              />
            ) : (
              <ul className="panel__list">
                {groupApprovals(pending).map((group) =>
                  group.kind === "batch" ? (
                    /*
                      连着的同类审批合成一张（HIB-119 剩余）。
                      为什么合并只发生在这里：会话底部是 App 一张 ApprovalView 一个实例地渲染的，
                      合并需要"整串列表"的视野——这个视野只有面板手里有。
                    */
                    <li
                      className={`pending${group.approvals[0]?.highRisk === true ? " pending--high" : ""}`}
                      data-testid="pending-item"
                      key={group.approvals.map((item) => item.id).join("+")}
                    >
                      <ApprovalStack approvals={group.approvals} onDecide={onDecide} />
                    </li>
                  ) : (
                    /*
                      和会话底部共用同一张卡（ApprovalCard）：影响面、目标路径、复制按钮、
                      挂起标记只有一份实现，不会出现"会话里看得到、面板里看不到"。
                      高风险行左边那道 3px 红条画在行上（.pending--high）：卡片嵌进来时
                      自己不画边框，否则待办里根本看不出哪条是删东西的。
                    */
                    <li
                      className={`pending${group.approval.highRisk ? " pending--high" : ""}`}
                      data-testid="pending-item"
                      key={group.approval.id}
                    >
                      <ApprovalCard approval={group.approval} onDecide={onDecide} testIdPrefix="pending" embedded />
                    </li>
                  ),
                )}
              </ul>
            )}
          </section>
        ) : (
          <section data-testid="approvals-history" aria-label="已处理">
            {/* 历史还在路上：给骨架，别让两个页签看起来都空着 */}
            {history === null && historyError === null ? (
              <DelayedSkeleton lines={4} label="正在读取审批历史" testId="approvals-history-skeleton" />
            ) : null}
            {/* 历史拉取失败同样要有重试入口：这里以前只把原因当正文显示，用户没有下一步 */}
            {historyError === null ? null : (
              <ErrorState
                title="没能读到审批历史"
                detail={historyError}
                onRetry={() => void loadHistory()}
                testId="approvals-history-error"
                retryTestId="approvals-history-retry"
              />
            )}
            {history !== null && history.length === 0 && historyError === null ? (
              <EmptyState
                title="还没有处理过的审批"
                hint="批准或拒绝之后，这里能查到是哪个 Bot 想做什么。"
                testId="approvals-history-empty"
              />
            ) : null}
            {history !== null && history.length > 0 ? (
              <>
                {/*
                  一行筛完"谁、结论、什么时候"。三个条件同时生效（与关系），
                  这样"上周它删过什么、我拒了没有"这种问题一次就能问出来。
                */}
                <div className="approvals-filters" role="group" aria-label="筛选已处理的审批">
                  <label className="approvals-filters__field">
                    <span className="approvals-filters__label">Bot</span>
                    <select
                      className="approvals-filters__select"
                      value={botFilter}
                      onChange={(event) => setBotFilter(event.target.value)}
                      data-testid="approvals-filter-bot"
                    >
                      <option value="all">全部</option>
                      {botOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="approvals-filters__field">
                    <span className="approvals-filters__label">结论</span>
                    <select
                      className="approvals-filters__select"
                      value={decisionFilter}
                      onChange={(event) => setDecisionFilter(event.target.value as DecisionFilter)}
                      data-testid="approvals-filter-decision"
                    >
                      <option value="all">全部</option>
                      <option value="approved">批准</option>
                      <option value="denied">拒绝</option>
                      <option value="expired">超时</option>
                      <option value="revoked">复核未通过</option>
                    </select>
                  </label>
                  <label className="approvals-filters__field">
                    <span className="approvals-filters__label">时间</span>
                    <select
                      className="approvals-filters__select"
                      value={timeFilter}
                      onChange={(event) => setTimeFilter(event.target.value as TimeFilter)}
                      data-testid="approvals-filter-time"
                    >
                      <option value="all">全部</option>
                      <option value="today">今天</option>
                      <option value="week">近 7 天</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm approvals-filters__reset"
                    onClick={resetFilters}
                    data-testid="approvals-filter-reset"
                  >
                    重置
                  </button>
                </div>
                {/* 筛空了必须说人话：这时候摆"还没有处理过的审批"是在说假话，历史就在那儿 */}
                {visibleHistory.length === 0 ? (
                  <EmptyState
                    title="这个组合下没有记录"
                    hint="换一个筛选条件，或者点「重置」看全部记录。"
                    testId="approvals-history-filtered-empty"
                  />
                ) : (
                  <ul className="panel__list">
                    {visibleHistory.map((item) => (
                      <ApprovalHistoryItem
                        item={item}
                        key={item.id}
                        agent={item.agentId === null ? undefined : agents.get(item.agentId)}
                      />
                    ))}
                  </ul>
                )}
              </>
            ) : null}
          </section>
        )}

        <section data-testid="approvals-grants">
          {/*
            读失败时标题只留文字：0 与旧值都在说"你记住的授权就这些"，
            而实际上可能一条都没读到。读成功且真的是 0 时才写 (0)。
          */}
          <h3 className="panel__section">
            {countLabel("已记住的授权", grants.length, grantsCountState)}
          </h3>
          {grantsCountState === "error" ? (
            <p className="panel__empty" role="status" data-testid="approvals-grants-error">
              授权列表没读到，稍后会自动重试。
            </p>
          ) : grants.length === 0 ? (
            grantsCountState === "ok" ? (
              <p className="panel__empty">还没有记住任何授权。批准时选「总是允许」才会出现在这里。</p>
            ) : null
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
function ApprovalHistoryItem({
  item,
  agent,
}: {
  item: ApprovalSummary;
  /** 找不到 Bot（被删了/还没拉到）时不画头像，只留名字 */
  agent: AgentSummary | undefined;
}): React.JSX.Element | null {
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
        <span className="history__bot">
          {agent === undefined ? null : <BotAvatar agent={agent} size={16} />}
          {item.agentName || "已删除的 Bot"}
        </span>
      </div>
      <div className="history__desc">{item.description}</div>
      <div className="history__reason">{item.reason}</div>
      <ApprovalFacts approval={item} testIdPrefix="history" />
      {/*
        复核没过的原因。徽标已经写了「已批准 · 复核未通过」，这里补"为什么"——
        只给结论等于让用户自己去猜是文件被换了还是规则收紧了（批次 A2）。
      */}
      {item.revokedReason ? (
        <div className="history__revoked-reason" data-testid="history-revoked-reason">
          复核未通过：{item.revokedReason}
        </div>
      ) : null}
      {item.resumeError ? (
        <div className="history__resume-error" data-testid="history-resume-error">
          上次续跑失败：{item.resumeError}
        </div>
      ) : null}
      {item.argsPreview ? (
        <details className="history__args">
          <summary>看看参数</summary>
          <pre>{item.argsPreview}</pre>
        </details>
      ) : null}
    </li>
  );
}

/**
 * 「结论」筛选：批准把 once / always 合成一档。
 *
 * 用户此刻问的是"我同意了没有"，不是"我记得住还是没记住"；
 * 拆成两档只会让下拉里多一个几乎没人选的选项。
 */
function matchesDecision(status: ApprovalSummary["status"], filter: DecisionFilter): boolean {
  if (filter === "all") return true;
  // 还没落定的不是历史结论（宿主不该返回，但接到了也别让它冒充"拒绝"）
  if (status === "pending" || status === "suspended") return false;
  if (filter === "approved") {
    return status === "approved_once" || status === "approved_task" || status === "approved_always";
  }
  if (filter === "denied") return status === "denied";
  if (filter === "revoked") return status === "revoked";
  return status === "expired";
}

/**
 * 「时间」筛选。
 *
 * 用本地日历零点而不是"往前推 24 小时"：用户说"今天"指的是日历上的今天。
 * 早上八点查"今天"却看不到昨晚十一点的记录，第一反应是筛选坏了。
 */
function matchesTime(decidedAt: number | null, filter: TimeFilter, now: number): boolean {
  if (filter === "all") return true;
  // 时间未知的记录只出现在「全部」里：塞进"今天"就是编了一个时间
  if (decidedAt === null) return false;
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  if (filter === "today") return decidedAt >= startOfToday;
  return decidedAt >= startOfToday - 6 * DAY_MS;
}
