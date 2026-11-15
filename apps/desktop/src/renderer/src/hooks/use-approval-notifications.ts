import { useEffect, useMemo, useRef } from "react";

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
}

/**
 * 审批通知的分发器（纯逻辑，可单测）。
 *
 * 三个约束：
 * 1. 只在窗口不在前台时弹——前台用户看得见卡片，再弹系统通知是打扰；
 * 2. 同一个审批 id 只弹一次——审批事件会因重连重放重复到达；
 * 3. 通知失败一律吞掉——headless / 权限被拒 / 系统没有通知服务时，
 *    界面里的审批卡仍然要能正常用。
 */
export function createApprovalNotifier(deps: ApprovalNotifierDeps): {
  consider: (approvals: ReadonlyArray<ApprovalNotice>) => void;
} {
  const seen = new Set<string>();
  return {
    consider(approvals) {
      for (const approval of approvals) {
        if (seen.has(approval.id)) continue;
        // 先记后判前台：前台见过的那条，之后窗口切到后台也不该补弹一次
        seen.add(approval.id);
        if (!deps.isBackground()) continue;
        try {
          const handle = deps.create("HiBot 需要你", { body: approval.description, tag: approval.id });
          if (handle !== null) handle.setOnClick(() => deps.onActivate(approval.id));
        } catch {
          // 通知不可用（headless、权限被拒、系统服务缺失）：降级为界面内卡片
        }
      }
    },
  };
}

/**
 * 新审批出现时弹系统通知（HIB-065）。
 *
 * 只在窗口不在前台时提醒：用户正盯着界面，卡片本身就在眼前。
 * App 传进来的回调负责打开「需要你」面板。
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
      }),
    [],
  );

  useEffect(() => {
    notifier.consider(approvals);
  }, [notifier, approvals]);
}
