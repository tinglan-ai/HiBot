import { useState } from "react";
import {
  DEFAULT_QUIET_HOURS,
  NOTIFY_MAX_INDIVIDUAL,
  browserNotifyStore,
  formatMinuteOfDay,
  readNotifySettings,
  writeNotifySettings,
  type NotifySettings,
  type QuietHours,
} from "../../../lib/notify-policy.js";

/** "22:00–08:00"。设置项与提示文案共用同一个格式化，免得两处各写一遍再对不上 */
function quietLabel(quiet: QuietHours): string {
  return `${formatMinuteOfDay(quiet.start)}–${formatMinuteOfDay(quiet.end)}`;
}

/**
 * 「通知」区（HIB-146）。
 *
 * 两个开关：要不要弹（总开关）、夜里要不要静音（免打扰 22:00–08:00）。
 * 上面那条结论行是给"我到底会不会被吵到"这个问题一个直接答案——
 * 两个勾选框各自都对，但用户要的是一句话，不是自己推。
 *
 * 偏好存在渲染器的 localStorage（hibot.notify），不进 ui.json：ui.json 的字段
 * 是主进程白名单写死的（pickUiPatch 只认四个键），而弹不弹是渲染器自己的决定，
 * 主进程一次都用不到。细节见 lib/notify-policy.ts 的注释。
 */
export function NotifySection(): React.JSX.Element {
  // 挂载时读一次就够：这是本面板独占的偏好，别处不会改它
  const [settings, setSettings] = useState<NotifySettings>(() => readNotifySettings(browserNotifyStore()));

  // 写回的事实直接用：存储被禁时 writeNotifySettings 仍返回改过的值，
  // 勾选框跟着用户的手，而"下次启动还记不记得"是另一回事
  function apply(patch: Partial<NotifySettings>): void {
    setSettings(writeNotifySettings(browserNotifyStore(), patch));
  }

  const quiet = settings.quietHours;
  const summary = !settings.enabled
    ? "系统通知已关闭：审批只会出现在应用内，需要你自己看一眼。"
    : quiet === null
      ? "现在任何时间都可能弹通知。"
      : `现在 ${quietLabel(quiet)} 保持安静，其余时间弹通知。`;

  return (
    <section className="system" aria-labelledby="notify-title" data-testid="settings-notify">
      <h3 className="system__title" id="notify-title">
        通知
      </h3>

      <div className="system__group">
        <label className="settings__field settings__field--check">
          <input
            type="checkbox"
            className="settings__checkbox"
            checked={settings.enabled}
            onChange={(event) => apply({ enabled: event.target.checked })}
            data-testid="settings-notify-enabled"
          />
          <span>
            <span className="settings__label">审批到达时弹系统通知</span>
            <span className="settings__hint">
              只在你没看 HiBot 的时候弹：窗口在前台时，审批卡就在眼前。同一个审批只提醒一次。
            </span>
          </span>
        </label>

        <label className="settings__field settings__field--check">
          <input
            type="checkbox"
            className="settings__checkbox"
            checked={quiet !== null}
            // 总开关关掉时这一项没有意义，但仍然显示当前值：勾掉总开关不该顺带改掉免打扰的选择
            disabled={!settings.enabled}
            onChange={(event) =>
              // 开启时回到默认窗口（22:00–08:00）；关掉时存 null 表示"明确不要免打扰"
              apply({ quietHours: event.target.checked ? DEFAULT_QUIET_HOURS : null })
            }
            data-testid="settings-notify-quiet"
          />
          <span>
            <span className="settings__label">免打扰 {quietLabel(DEFAULT_QUIET_HOURS)}</span>
            <span className="settings__hint">
              这段时间里不弹系统通知。期间到达的审批不会在早上补弹一串——那时它们大多已经不重要了。
            </span>
          </span>
        </label>
      </div>

      {/*
        结论行。role=status：勾选之后读屏会念出"现在会怎样"，
        而不是只有勾选框本身的开关状态——那是"设置成了什么"，不是"会发生什么"。
      */}
      <p className="notify__now" role="status" data-testid="settings-notify-status">
        {summary}
      </p>

      <p className="settings__hint">
        一分钟内超过 {NOTIFY_MAX_INDIVIDUAL} 条会合并成一条「还有 N 条在等你」，不会刷出一屏。
      </p>
    </section>
  );
}
