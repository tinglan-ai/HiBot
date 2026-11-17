/**
 * 「通知」区（本轮新增的接缝）。
 *
 * 系统通知已经能用（审批到达且窗口不在前台时弹一次），但"什么时候**不该**弹"
 * 还没有任何界面：夜里的审批照样把人叫醒。这一段就是给它留的位置。
 *
 * 现在是一句占位：真正的内容由通知这一支在同一个文件里补齐，设置面板不用改。
 */
export function NotifySection(): React.JSX.Element {
  return (
    <section className="system" aria-labelledby="notify-title" data-testid="settings-notify">
      <h3 className="system__title" id="notify-title">
        通知
      </h3>
      <p className="settings__hint">正在准备通知设置…</p>
    </section>
  );
}
