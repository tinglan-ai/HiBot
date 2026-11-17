import { useEffect, useState } from "react";
import { errorText } from "../../../lib/error.js";
import {
  currentBridge,
  loadPrefs,
  savePrefs,
  type UiPrefs,
  type UiPrefsState,
} from "../../../lib/prefs.js";

/**
 * 「系统」区（HIB-144/145）：关闭窗口的行为、开机自启、窗口记忆。
 *
 * 为什么要独立一段而不是继续塞进「外观」：这三项改的不是界面长相，而是
 * "点了 × 应用还在不在、明天开机它在不在"。用户是带着"我是不是把它关掉了"这个疑问进来的，
 * 把它和主题色混在一起答不了这个问题。
 *
 * 状态在这里自己拉，不往 SettingsPanel 抬 props：整个应用只有这一处读写它们，
 * 抬上去只会让网关表单多背三个无关的字段。
 */
export function SystemSection(): React.JSX.Element {
  // 桥在挂载时取一次：window.hibot 是 preload 注入的，整个进程生命周期不会变
  const [bridge] = useState(currentBridge);
  // null = 还在读。此时开关一律禁用：先显示"关"再跳成"开"是在说假话
  const [state, setState] = useState<UiPrefsState | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (bridge === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const next = await loadPrefs(bridge);
        if (!cancelled) setState(next);
      } catch (error) {
        // 读不到就把原因说出来，而不是默默显示一排"关"的开关
        if (!cancelled) setStatus({ text: errorText(error), tone: "bad" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  async function apply(patch: Partial<UiPrefs>): Promise<void> {
    if (bridge === null || state === null) return;
    setBusy(true);
    const result = await savePrefs(bridge, patch, state);
    // 用回包里的状态，不本地翻转：开机自启可能被系统拒绝，那时开关必须跳回系统的实际值
    setState(result.state);
    setStatus(
      result.ok
        ? { text: "已生效", tone: "ok" }
        : { text: result.error ?? "没有保存成功", tone: "bad" },
    );
    setBusy(false);
  }

  if (bridge === null) {
    return (
      <section className="system" aria-labelledby="system-title" data-testid="settings-system">
        <h3 className="system__title" id="system-title">
          系统
        </h3>
        <p className="settings__hint">这版外壳没有接上系统设置，重新安装 HiBot 后可恢复。</p>
      </section>
    );
  }

  const prefs = state?.prefs ?? null;
  const disabled = busy || state === null;
  const closeToTray = prefs?.closeToTray ?? true;

  return (
    <section className="system" aria-labelledby="system-title" data-testid="settings-system">
      <h3 className="system__title" id="system-title">
        系统
      </h3>

      <div className="system__group">
        <span className="appearance__label" id="system-close-label">
          关闭窗口时
        </span>
        {/*
          分段控件复用外观区的样式（.appearance__segments / .appearance__segment）：
          这是同一个面板里的同一种控件，重写一份等于给以后改样式留两处。
          只有列数不同，见 47-system.css。
        */}
        <div
          className="appearance__segments system__segments"
          role="group"
          aria-labelledby="system-close-label"
        >
          <button
            type="button"
            className="appearance__segment"
            aria-pressed={closeToTray}
            onClick={() => void apply({ closeToTray: true })}
            disabled={disabled}
            data-testid="settings-close-tray"
          >
            收进托盘
          </button>
          <button
            type="button"
            className="appearance__segment"
            aria-pressed={!closeToTray}
            onClick={() => void apply({ closeToTray: false })}
            disabled={disabled}
            data-testid="settings-close-quit"
          >
            直接退出
          </button>
        </div>
        <span className="settings__hint">
          {closeToTray
            ? "点 × 后 HiBot 留在托盘，正在跑的回合和等着的审批不会中断。要真正退出，用托盘菜单的「退出 HiBot」。"
            : "点 × 就退出 HiBot，正在跑的回合会中断。"}
        </span>
      </div>

      <label className="settings__field settings__field--check">
        <input
          type="checkbox"
          className="settings__checkbox"
          checked={state?.autostart ?? false}
          disabled={disabled}
          onChange={(event) => void apply({ launchAtLogin: event.target.checked })}
          data-testid="settings-autostart"
        />
        <span>
          <span className="settings__label">开机自启</span>
          <span className="settings__hint">
            登录系统后自动启动，只到托盘、不弹窗。这里显示的是系统里的实际状态：在任务管理器里关掉后，它会跟着变回关。
          </span>
        </span>
      </label>

      <label className="settings__field settings__field--check">
        <input
          type="checkbox"
          className="settings__checkbox"
          checked={prefs?.rememberWindow ?? true}
          disabled={disabled}
          onChange={(event) => void apply({ rememberWindow: event.target.checked })}
          data-testid="settings-remember-window"
        />
        <span>
          <span className="settings__label">记住窗口大小与位置</span>
          <span className="settings__hint">
            下次打开时回到上次的位置与尺寸。换了显示器、或者上次那块副屏拔掉了，会回到主屏中间。
          </span>
        </span>
      </label>

      <p
        className={`settings__status ${status === null ? "" : `settings__status--${status.tone}`}`}
        role="status"
        data-testid="settings-system-status"
      >
        {state === null && status === null ? "正在读取系统设置…" : (status?.text ?? "")}
      </p>
    </section>
  );
}
