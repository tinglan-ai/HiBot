import { useState } from "react";
import { type ApprovalView } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { formatGrantExpiry } from "../../../lib/time.js";

/**
 * 「今晚不处理它会失效」从剩余多久开始说。
 *
 * 后台回合的审批能等 12 小时（计划 A4），而快到点的那一刻恰恰最容易被错过：
 * 卡片上只写一个过期时间点，凌晨扫一眼的人不会去心算还剩多久。
 */
const EXPIRING_SOON_MS = 60 * 60 * 1000;

/**
 * 卡片能拿到的审批单：宿主 DTO 一直带发起人（ApprovalSummary.agentName），
 * 渲染器的 ApprovalView 还没声明它。这里按"可能有"收下，有就显示、没有就不编造，
 * 不用为一行字去改客户端的接口类型。
 */
export type ApprovalWithAuthor = ApprovalView & { agentName?: string | null | undefined };

/**
 * 审批卡卡头的盾牌图标。
 *
 * 内联 SVG 而不是图标库：项目不引依赖，且它和工具卡的图标同一档线宽（16px、1.3 stroke）。
 * 盾牌表达"这是一道闸门"，感叹号表达"它在等你"，两者都不靠颜色单独承载。
 */
export function ApprovalGlyph(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M8 2.2 12.8 4v3.4c0 3-1.9 5.3-4.8 6.4-2.9-1.1-4.8-3.4-4.8-6.4V4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M8 5.8v2.8M8 10.9h.01" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 审批卡。这是产品的"闸门"：没有它，工具就等于把用户的电脑交出去。
 * 三类不显示"总是允许"与"本任务内允许"：递归删除、系统目录、密钥读取（grantScope 为 null）。
 *
 * 卡片和审批中心的待办行共用这个组件（testIdPrefix 只影响测试选择器，不影响逻辑）：
 * 待办里再复制一份按钮和文案，迟早会出现"会话里显示影响面、面板里不显示"的漂移。
 */
/** 标题已写出「动作 · 对象」时，正文只保留后果与影响面，避免同一件事说两遍 */
function conciseApprovalReason(reason: string, highRisk: boolean): string {
  const match = /^要[^，,]+[，,]\s*(.+)$/.exec(reason.trim());
  if (!match) return reason;
  const tail = match[1] ?? "";
  if (highRisk && tail === "无法撤销") return "会连内容一起删除，不可撤销";
  return tail || reason;
}

export function ApprovalCard({
  approval,
  onDecide,
  testIdPrefix = "approval",
  embedded = false,
}: {
  approval: ApprovalWithAuthor;
  onDecide: (id: string, decision: "once" | "task" | "always" | "deny") => void;
  /** 审批中心用 pending：保留原有 data-testid= pending-deny 等选择器 */
  testIdPrefix?: string;
  /** 嵌在待办列表里：去掉卡片自己的边框与底色，避免双层框 */
  embedded?: boolean;
}): React.JSX.Element {
  // 终态的"续跑失败"也从待办接口返回（它还没执行），但不能再让用户点批准——
  // 点了只会 409。这不是"按钮区变了"，是它本来就不该有按钮。
  const decidable =
    approval.status === undefined || approval.status === "pending" || approval.status === "suspended";
  /**
   * 快过期的提醒只给后台回合的审批。
   *
   * 交互回合的 1 小时本来就在眼前，到点自然会转成「已超时」；只有"夜里跑起来、
   * 早上才有人看"的那些才需要被提前喊一声。旧宿主不带 background，按交互回合算。
   */
  const leftMs = approval.expiresAt - Date.now();
  const expiringSoon = approval.background === true && leftMs > 0 && leftMs < EXPIRING_SOON_MS;

  return (
    <div
      className={`approval${embedded ? " approval--embedded" : ""}${
        approval.highRisk ? " approval--high" : ""
      }${approval.status === "suspended" ? " approval--suspended" : ""}`}
      data-testid={`${testIdPrefix}-card`}
    >
      <div className="approval__head">
        <span className="approval__dot" aria-hidden="true">
          <ApprovalGlyph />
        </span>
        需要你确认
        {decidable ? (
          <span className="approval__status">
            {approval.status === "suspended" ? "已挂起" : "待处理"}
          </span>
        ) : null}
      </div>
      {approval.status === "suspended" ? (
        <span className="approval__suspended" data-testid={`${testIdPrefix}-suspended`}>
          已挂起 · 回合停在这里，决定后接着跑
        </span>
      ) : null}
      {/*
        谁想干这件事。群聊里同一会话有多只 Bot，"是哪个同事要删我文件"比"要删什么"更先要认人；
        单聊显示也不碍事。宿主没给名字（老数据、Bot 已删）就整行不出现，不写「未知 Bot」占地方。
      */}
      {approval.agentName ? (
        <div className="approval__author" data-testid={`${testIdPrefix}-author`}>
          由「{approval.agentName}」发起
        </div>
      ) : null}
      <div className="approval__desc">{approval.description}</div>
      <div className="approval__reason">{conciseApprovalReason(approval.reason, approval.highRisk)}</div>
      {expiringSoon ? (
        <div className="approval__expiring" role="status" data-testid={`${testIdPrefix}-expiring`}>
          今晚不处理它会失效（{formatGrantExpiry(approval.expiresAt, Date.now())}）
        </div>
      ) : null}
      <ApprovalFacts approval={approval} testIdPrefix={testIdPrefix} />
      {approval.resumeError ? (
        <div className="approval__resume-error" data-testid={`${testIdPrefix}-resume-error`}>
          上次续跑失败：{approval.resumeError}
        </div>
      ) : null}
      {approval.argsPreview ? (
        <details className="approval__args">
          <summary>看看参数</summary>
          <pre>{approval.argsPreview}</pre>
        </details>
      ) : null}
      {decidable ? (
        <div className="approval__actions">
          {/* 从左到右：拒绝（文字）→ 总是允许（描边）→ 本任务内允许（描边）→ 允许这一次（实心主操作）。
              主操作靠"实心品牌色"这一件事表态，其余按钮只做退让，不抢视线。 */}
          <button
            className="btn btn--text btn--danger"
            data-testid={`${testIdPrefix}-deny`}
            onClick={() => onDecide(approval.id, "deny")}
          >
            拒绝
          </button>
          {approval.grantScope ? (
            <>
              <button
                className="btn btn--ghost"
                data-testid={`${testIdPrefix}-always`}
                onClick={() => onDecide(approval.id, "always")}
              >
                总是允许
              </button>
              <button
                className="btn btn--ghost"
                data-testid={`${testIdPrefix}-task`}
                title="任务结束后失效"
                aria-label="本任务内允许（任务结束后失效）"
                onClick={() => onDecide(approval.id, "task")}
              >
                本任务内允许
              </button>
            </>
          ) : null}
          <button
            className="btn"
            data-testid={`${testIdPrefix}-once`}
            onClick={() => onDecide(approval.id, "once")}
          >
            允许这一次
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 影响面 + 目标绝对路径。
 *
 * 历史行与待办卡都用它，保证"这条审批会动到什么"在不同页面是同一句话。
 */
export function ApprovalFacts({
  approval,
  testIdPrefix = "approval",
}: {
  approval: Pick<ApprovalView, "impact" | "highRisk" | "targetPath">;
  testIdPrefix?: string;
}): React.JSX.Element {
  return (
    <>
      <div
        className={`approval__impact${approval.highRisk ? " approval__impact--high" : ""}`}
        data-testid={`${testIdPrefix}-impact`}
      >
        {approval.highRisk ? (
          <span className="approval__risk" data-testid={`${testIdPrefix}-high-risk`}>
            高风险
          </span>
        ) : null}
        <span>{approval.impact}</span>
      </div>
      {approval.targetPath ? <ApprovalTargetPath path={approval.targetPath} testIdPrefix={testIdPrefix} /> : null}
    </>
  );
}

/** 目标路径单独一行，带复制按钮：绝对路径要能原样拿走，而不是让用户照着敲。 */
function ApprovalTargetPath({
  path,
  testIdPrefix,
}: {
  path: string;
  testIdPrefix: string;
}): React.JSX.Element {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const copy = (): void => {
    void copyText(path).then((ok) => setCopyState(ok ? "copied" : "failed"));
  };

  return (
    <div className="approval__target">
      <span className="approval__target-label">目标路径</span>
      <code
        className="approval__target-path"
        data-testid={`${testIdPrefix}-target`}
        title={path}
      >
        {path}
      </code>
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        data-testid={`${testIdPrefix}-copy`}
        onClick={copy}
      >
        复制
      </button>
      {copyState === "idle" ? null : (
        <span
          className={`approval__copy-status${copyState === "failed" ? " approval__copy-status--bad" : ""}`}
          role="status"
          data-testid={`${testIdPrefix}-copy-status`}
        >
          {copyState === "copied" ? "已复制" : "复制失败，请手动选择路径"}
        </span>
      )}
    </div>
  );
}
