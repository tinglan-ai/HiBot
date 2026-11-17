import { useEffect, useMemo, useRef } from "react";
import {
  DEFAULT_NOTIFY_SETTINGS,
  NOTIFY_SUMMARY_TAG,
  browserNotifyStore,
  createBurst,
  readNotifySettings,
  shouldNotify,
  takeBurst,
  type BurstState,
  type NotifySettings,
} from "../lib/notify-policy.js";
import { deepLinkBridge, emitOpen, normalizeOpenTarget } from "../lib/ui-events.js";

/** 系统通知只需要这两个能力：挂点击回调、关掉。测试不必依赖 DOM 的 Notification 类型 */
export interface NotificationHandle {
  setOnClick(handler: () => void): void;
  close(): void;
}

export interface ApprovalNotice {
  id: string;
  /** 审批描述，直接作为通知正文：通知里必须说清"它想干什么" */
  description: string;
}

export interface ApprovalNotifierDeps {
  /** 窗口是否不在前台。document.hidden 或焦点不在窗口里都算 */
  isBackground: () => boolean;
  /** 创建系统通知；环境不支持时返回 null（不能因为通知失败挡住审批卡） */
  create: (title: string, options: { body: string; tag: string }) => NotificationHandle | null;
  /** 用户点了通知：聚焦窗口并打开「需要你」面板 */
  onActivate: (approvalId: string) => void;
  /**
   * 通知策略的输入（总开关 + 免打扰窗口）。
   *
   * 可选：老调用方（以及只需要"去重 + 前台不弹"的单测）不必构造它，
   * 缺省就是"一切放行"。每次 consider 都重读一次，所以设置面板一改就生效，
   * 不需要在 hook 里维护一份会过期的副本。
   */
  policy?: () => NotifySettings;
  /** 判定时刻。默认 Date.now；单测与 E2E 用它把"深夜 23:00"造出来 */
  now?: () => number;
}

/** 标题只有一个：系统通知的标题不承载信息，正文才是"它想干什么" */
const TITLE = "HiBot 需要你";

/**
 * 审批通知的分发器（纯逻辑，可单测）。
 *
 * 五个约束：
 * 1. 只在窗口不在前台时弹——前台用户看得见卡片，再弹系统通知是打扰；
 * 2. 同一个审批 id 只弹一次——审批事件会因重连重放重复到达；
 * 3. 免打扰 / 总开关由 lib/notify-policy 判定，这里不做时间计算；
 * 4. 一分钟内超过 6 条就折叠成一条摘要（同一个 tag，后一条替换前一条），
 *    否则审批一多就是六个通知叠在屏幕上；
 * 5. 通知失败一律吞掉——headless / 权限被拒 / 系统没有通知服务时，
 *    界面里的审批卡仍然要能正常用。
 */
export function createApprovalNotifier(deps: ApprovalNotifierDeps): {
  consider: (approvals: ReadonlyArray<ApprovalNotice>) => void;
} {
  const seen = new Set<string>();
  // 窗口起点给 0：第一次 consider 一定"已过期"，等于从当前时刻开一个新窗口
  let burst: BurstState = createBurst(0);

  /** 一次性动作：创建通知、挂点击。任何一步失败都只当"这条没弹出来" */
  function show(body: string, tag: string, onClick: () => void): void {
    try {
      const handle = deps.create(TITLE, { body, tag });
      if (handle !== null) handle.setOnClick(onClick);
    } catch {
      // 通知不可用（headless、权限被拒、系统服务缺失）：降级为界面内卡片
    }
  }

  return {
    consider(approvals) {
      const now = deps.now?.() ?? Date.now();
      const settings = deps.policy?.() ?? DEFAULT_NOTIFY_SETTINGS;
      // isBackground 只问一次：一批审批到达时，窗口状态不会在循环中间变
      const background = deps.isBackground();

      for (const approval of approvals) {
        const verdict = shouldNotify({
          now,
          hidden: background,
          focused: !background,
          alreadyNotified: seen.has(approval.id),
          quietHours: settings.quietHours,
          enabled: settings.enabled,
        });
        /*
         * 先记后判：前台见过的那条，之后窗口切到后台也不该补弹一次；
         * 免打扰期间到达的那些同理——早上八点一次性弹出二十条过期的提醒，
         * 比不弹更糟（用户早就处理完或者早就不在意了）。
         */
        seen.add(approval.id);
        if (!verdict.notify) continue;

        const take = takeBurst(burst, now);
        burst = take.state;
        if (take.kind === "individual") {
          show(approval.description, approval.id, () => deps.onActivate(approval.id));
          continue;
        }
        /*
         * 摘要：tag 固定，所以后一条会把前一条换掉，通知中心里只有一条。
         * 点击摘要要落到**某一条真实审批**上（摘要自己没有 id），
         * 而且必须是真实存在的 id——编一个假的下去，App 将来按 id 定位时会跳空。
         */
        const mergedId = approval.id;
        show(`还有 ${take.merged} 条在等你`, NOTIFY_SUMMARY_TAG, () => deps.onActivate(mergedId));
      }
    },
  };
}

/**
 * 新审批出现时弹系统通知（HIB-065）。
 *
 * 只在窗口不在前台时提醒：用户正盯着界面，卡片本身就在眼前。
 * App 传进来的回调负责打开「需要你」面板。
 *
 * 同一个 hook 还负责深链（HIB-148）：外壳把 hibot://open/... 解析成目标发过来后，
 * 这里把它转成渲染器事件（lib/ui-events），「打开需要你」直接复用通知点击那条回调。
 * 为什么深链挂在这个 hook 里而不是 App：App 不在本支线的改动范围，而这个 hook
 * 本来就在 App 顶层挂着（只要有审批列表），挂在这里等于零侵入地接上了。
 */
export function useApprovalNotifications(
  approvals: ReadonlyArray<ApprovalNotice>,
  onActivate: (approvalId: string) => void,
): void {
  // 回调放 ref：App 每次渲染都传新函数时，不该重建 notifier（会丢掉"已弹过"的集合）
  const activateRef = useRef(onActivate);
  useEffect(() => {
    activateRef.current = onActivate;
  }, [onActivate]);

  const notifier = useMemo(
    () =>
      createApprovalNotifier({
        isBackground: () =>
          typeof document !== "undefined" && (document.hidden || !document.hasFocus()),
        create: (title, options) => {
          // HTML5 Notification 在 Electron 里可用；headless 环境可能整个不存在
          if (typeof Notification === "undefined") return null;
          const notification = new Notification(title, options);
          return {
            setOnClick: (handler) => {
              // addEventListener 而不是 onclick：不影响将来别处再挂监听
              notification.addEventListener("click", handler, { once: true });
            },
            close: () => notification.close(),
          };
        },
        onActivate: (approvalId) => {
          try {
            window.focus();
          } catch {
            // 某些环境不允许脚本聚焦窗口：面板仍然要打开
          }
          activateRef.current(approvalId);
        },
        policy: () => readNotifySettings(browserNotifyStore()),
        now: () => Date.now(),
      }),
    [],
  );

  useEffect(() => {
    notifier.consider(approvals);
  }, [notifier, approvals]);

  /*
   * 深链订阅。
   *
   * 挂一次就够：preload 那边会把"订阅之前就到达"的目标攒着补发（首启就是深链时，
   * 消息比 React 挂载更早到），所以这里不需要处理时序。
   * 不支持的旧外壳返回 null，直接不管——深链没有也要能正常用。
   */
  useEffect(() => {
    const bridge = deepLinkBridge(typeof window === "undefined" ? null : window);
    if (bridge === null) return;
    return bridge.onDeepLink((raw) => {
      const target = normalizeOpenTarget(raw);
      if (target === null) return;
      // 先广播：App 以后加一个 switch 就能接管 tasks / session，不用再改这个 hook
      emitOpen(target);
      if (target.kind !== "approvals") return;
      try {
        window.focus();
      } catch {
        // 同上：焦点拿不到也要把面板打开
      }
      /*
       * 深链没有具体审批 id（hibot://open/approvals 是"打开列表"）。App 现在的回调
       * 不看这个参数（它只把面板打开并重拉列表），所以传空串而不是编一个假 id——
       * 将来 App 真要按 id 定位时，这里再加一条分支。
       */
      activateRef.current("");
    });
  }, []);
}
