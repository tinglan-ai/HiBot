import { useEffect, useState } from "react";

/**
 * 空态 / 错误态 / 骨架屏三件套（HIB-052）。
 *
 * 抽出来的理由不是"少写几行 className"，而是这三种状态此前各写了一遍：
 * 有的只有一句话、有的带按钮、有的干脆把失败画成"正在载入…"——
 * 债务表点名的假空态（`listAgents` 失败一次后左栏永远停在「没有 Bot」）就是这么来的。
 * 统一成组件之后，"失败必须给下一步"变成默认行为，而不是每个调用点自己记得。
 *
 * 三个组件都刻意不写 hook：单测可以像普通函数一样直接调用拿元素树，
 * 从而验证"点按钮真的会调到回调"。renderToStaticMarkup 只验得出结构，验不了这个。
 *
 * 唯一带 hook 的是 DelayedSkeleton：它必须自己数时间（"加载超过 120ms 才画"），
 * 这件事没法交给调用方——每个调用点各写一个定时器，阈值迟早各说各话。
 */

/** 空态里的引导动作。没有它时只显示说明文字，不摆一个点了没反应的按钮 */
export interface FeedbackAction {
  label: string;
  onClick: () => void;
  testId?: string;
}

/**
 * 加载多久才值得画骨架。
 *
 * 本地宿主一次往返常常几十毫秒就回来了：立刻画骨架、再跳成内容，屏幕上就是"闪一下"，
 * 比什么都不画更像卡顿。120ms 是"人已经开始觉得在等"的位置——
 * 比它短的空窗什么都不画才安静，比它长的才需要一句"正在来"。
 */
const SKELETON_DELAY_MS = 120;

/**
 * 空态与错误态共用的引导按钮。
 *
 * 两处原来各写一遍 className 与属性拼装，改口径要改两处（而且很容易只改一处）。
 * 样式仍统一挂在 .feedback__action 上（见 90-onboarding.css 的反馈三态一节）。
 */
function FeedbackActionButton({
  label,
  onClick,
  testId,
  disabled,
}: {
  label: string;
  onClick: () => void;
  testId?: string;
  disabled?: boolean;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="btn btn--ghost btn--sm feedback__action"
      onClick={onClick}
      disabled={disabled}
      {...(testId === undefined ? {} : { "data-testid": testId })}
    >
      {label}
    </button>
  );
}

/**
 * 空态：这里本来该有东西，但现在没有，并告诉用户下一步做什么。
 *
 * 不用 role="alert"：空态不是"出事了"，读屏每次进面板都播报一遍会很吵。
 */
export function EmptyState({
  title,
  hint,
  action,
  testId = "empty-state",
  titleClassName = "",
}: {
  title: string;
  hint?: string;
  action?: FeedbackAction;
  testId?: string;
  /**
   * 额外的标题类名（兼容旧选择器）。
   *
   * 消息区空态原来用的是 `.empty__title`，e2e/smoke 拿它当"空状态可见"的判据。
   * 测试是行为契约，组件内部重组不该让它红——所以类名留着，
   * 而不是顺手去改那条断言（改了就等于把"空态在不在"的验收悄悄降级）。
   */
  titleClassName?: string;
}): React.JSX.Element {
  return (
    <div className="feedback feedback--empty" data-testid={testId} role="status">
      <p className={`feedback__title${titleClassName === "" ? "" : ` ${titleClassName}`}`}>{title}</p>
      {hint === undefined ? null : <p className="feedback__hint">{hint}</p>}
      {action === undefined ? null : (
        <FeedbackActionButton
          label={action.label}
          onClick={action.onClick}
          {...(action.testId === undefined ? {} : { testId: action.testId })}
        />
      )}
    </div>
  );
}

/**
 * 错误态：拉取失败时给原因与重试入口。
 *
 * 与空态必须分开：把"请求失败"画成"这里什么都没有"，用户会以为数据真的没了，
 * 而实际上点一下重试就回来了——这正是这条组件存在的全部意义。
 */
export function ErrorState({
  title,
  detail,
  onRetry,
  retryLabel = "重试",
  retrying = false,
  testId = "error-state",
  retryTestId = "error-state-retry",
}: {
  title: string;
  /** 原始原因（宿主返回的人话）。没有就不显示，不编造一句"未知错误" */
  detail?: string | null;
  /** 没有重试动作时（比如 4xx 再点也没用）只显示原因 */
  onRetry?: (() => void) | undefined;
  retryLabel?: string;
  retrying?: boolean;
  testId?: string;
  retryTestId?: string;
}): React.JSX.Element {
  return (
    <div className="feedback feedback--error" data-testid={testId} role="alert">
      <p className="feedback__title">{title}</p>
      {detail === undefined || detail === null || detail === "" ? null : (
        <p className="feedback__hint feedback__detail">{detail}</p>
      )}
      {onRetry === undefined ? null : (
        <FeedbackActionButton
          label={retrying ? `${retryLabel}中…` : retryLabel}
          onClick={onRetry}
          disabled={retrying}
          testId={retryTestId}
        />
      )}
    </div>
  );
}

/**
 * 骨架屏：还没拉到数据时的占位。
 *
 * 与"空态"的区别是诚实：数据在路上的时候说"还没有"，就是在说假话。
 * 行数由调用方按真实内容给，别写死——三行的骨架配一条结果，落地时会跳一下。
 */
export function Skeleton({
  lines = 3,
  label = "正在载入",
  testId = "skeleton",
}: {
  lines?: number;
  /** 读屏念的那句话。视觉用户只看到灰条，读屏用户得知道在等什么 */
  label?: string;
  testId?: string;
}): React.JSX.Element {
  return (
    <div className="feedback feedback--skeleton" data-testid={testId} role="status" aria-label={label}>
      {Array.from({ length: Math.max(1, lines) }, (_, index) => (
        <span className="feedback__bone" key={index} aria-hidden="true" />
      ))}
    </div>
  );
}

/**
 * 迟到的骨架：只有在"等得有点久了"之后才出现。
 *
 * 存在的理由是一条踩过的经验：本地请求 30ms 就回来，两个状态都会画一帧——
 * 先空后满，看起来像闪了一下。所以这里前 120ms 什么都不画：
 * 短的等待是"没感觉"，长的等待才有"正在来"。调用方只要在加载中挂上它、
 * 加载完摘掉它就行，不需要自己数时间（阈值只该有一个）。
 */
export function DelayedSkeleton({
  lines = 3,
  label = "正在载入",
  testId = "skeleton",
}: {
  lines?: number;
  label?: string;
  testId?: string;
}): React.JSX.Element | null {
  const [due, setDue] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDue(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  // 到点前留白：这一小段安静比"闪一下"更接近事实（此刻确实还没有东西可看）
  return due ? <Skeleton lines={lines} label={label} testId={testId} /> : null;
}
