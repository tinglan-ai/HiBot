/**
 * 离线黄条（《03-交互》§4.4）。
 *
 * 它不是遮罩、也不禁用输入框：设计文档明确要求断网时"照样能查、能打字"。
 * 这条 28px 的带子只负责三件事——说出现在是什么状态、说清有多少句在排队、
 * 恢复的那一刻让用户看到"你排的话已经发出去了"，然后自己让开。
 *
 * 组件本身没有 hook：单测可以直接调它拿元素树（同 components/feedback.tsx），
 * 2 秒自动消失那种计时归 App 管，组件只画它被要求画的那一帧。
 */

import { OUTBOX_LIMIT } from "../lib/outbox.js";

export type OfflinePhase =
  /** 确实断线了：黄条 */
  | "offline"
  /** 正在自动重连：仍是黄条，文案换成"在努力"而不是让用户以为要手动做点什么 */
  | "reconnecting"
  /** 刚恢复：绿条，几秒后自己消失 */
  | "recovered";

export interface OfflineBannerProps {
  phase: OfflinePhase;
  /** 队列里还没送出去的条数 */
  pending: number;
  /** 这次断线期间因超上限被丢掉的条数；0 时一个字都不提 */
  dropped?: number;
  /** 这次恢复真的送出去了几条；0 时同样不提 */
  sent?: number;
  onClose: () => void;
}

/**
 * 条子上那句话。
 *
 * 单独抽成纯函数是为了能对"哪几种情况必须说出来"逐条断言：
 * 尤其是丢弃数——用户写的话被丢掉时界面必须承认，这是这条功能最不能糊弄的一处。
 */
export function offlineBannerText({ phase, pending, dropped = 0, sent = 0 }: OfflineBannerProps): string {
  // 上限直接读 outbox 里那个数：文案里写死"5 条"迟早和真的上限对不上
  const lost = dropped > 0 ? ` · 已丢弃 ${dropped} 条（最多排队 ${OUTBOX_LIMIT} 条）` : "";
  if (phase === "recovered") {
    // 恢复也分"排的话都送到了"和"送出去几条"：不说数字，用户没法核对有没有漏
    const done = sent > 0 ? ` · 已发出 ${sent} 条` : "";
    return `已恢复连接${done}${lost}`;
  }
  if (phase === "reconnecting") {
    return pending > 0 ? `正在重连… · 待发送 ${pending} 条` : "正在重连…";
  }
  // 离线：0 条时不能写"待发送 0 条"——那读起来像"你的字没被记住"
  return pending > 0
    ? `当前离线 · 待发送 ${pending} 条，恢复后自动发${lost}`
    : `当前离线 · 恢复后自动重连，你照样可以打字${lost}`;
}

export function OfflineBanner(props: OfflineBannerProps): React.JSX.Element {
  const text = offlineBannerText(props);
  return (
    /*
     * role=status + aria-live=polite：断网是"状态"，读屏用户不会自己看到这条带子，
     * 又不能像错误那样打断（role=alert）——他正在打字，被抢读等于把字弄乱。
     */
    <div
      className={`offline-banner offline-banner--${props.phase}`}
      role="status"
      aria-live="polite"
      data-testid="offline-banner"
    >
      {/* 颜色不是唯一的信息载体：黄/绿两种底色之外，文字自己就说清了是哪种状态 */}
      <span className="offline-banner__text" data-testid="offline-text">
        {text}
      </span>
      <button
        type="button"
        className="offline-banner__close"
        onClick={props.onClose}
        // 纯图形的按钮必须自己给名字，否则读屏念"按钮"
        aria-label={props.phase === "recovered" ? "关闭提示" : "关闭离线提示"}
        title="关闭提示"
        data-testid="offline-close"
      >
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
          <path
            d="M2.5 2.5l7 7M9.5 2.5l-7 7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
