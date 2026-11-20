import { useEffect, useState } from "react";
import type { PermissionSettings } from "@hibot/protocol";
import { BOT_TIER_OPTIONS, type BotTier } from "../../../lib/agents.js";
import { errorText } from "../../../lib/error.js";
import type { HibotClient } from "../../../lib/client.js";

/**
 * 「权限」区：宿主的全局档位，也就是所有 Bot 的硬上限。
 *
 * 为什么必须有这一段：以前这个值只存在于宿主启动参数里，界面上没有任何入口能改它。
 * 于是 Bot 设置里选「完全」永远不会生效（生效档位取更严者），表单只能说
 * "选它不会生效：宿主上限是「工作区」"——用户读完那句话什么也做不了。
 * 说清"你改不动"却不给出路，等于承认这台机器上没有出口。
 *
 * 为什么放在「系统」上面：这一段回答"它能动我多少东西"，比"应用怎么活着"更该先看到。
 *
 * 为什么是三个带代价说明的选项而不是一个下拉：这是授权决定，
 * 三档的代价必须**在点之前**就能横向比较（和 Bot 设置里那一格一致，两处学同一件事）。
 *
 * 状态自己拉，不往 SettingsPanel 抬：整个应用只有这里读写全局档位。
 */
export function PermissionSection({ client }: { client: HibotClient }): React.JSX.Element {
  // null = 还没拉到。先显示"工作区"再跳成"完全"就是在说假话，所以宁可禁用等它
  const [settings, setSettings] = useState<PermissionSettings | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const next = await client.getPermissionSettings();
        if (!cancelled) setSettings(next);
      } catch (error) {
        // 读不到就说原因：一排禁用的按钮不解释自己，用户只会以为坏了
        if (!cancelled) setStatus({ text: errorText(error), tone: "bad" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  /** 点一下就是"从现在起按这个档跑"。没有二次确认：档位随时能改回来，而多一步确认会让"放宽"显得像默认选项 */
  async function apply(tier: BotTier): Promise<void> {
    if (settings === null || busy) return;
    setBusy(true);
    try {
      // 用回包里的现状，不本地翻转：写盘失败时界面必须停在旧的档，
      // 否则"已生效"这三个字就成了最坏的一种谎
      setSettings(await client.setGlobalPermission(tier));
      setStatus({ text: "已生效：下一条消息就按新档执行，不用重启。", tone: "ok" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  const current = settings?.global ?? null;
  const disabled = busy || settings === null;

  return (
    <section className="system" aria-labelledby="permission-title" data-testid="settings-permission">
      <h3 className="system__title" id="permission-title">
        权限
      </h3>

      <div className="system__group">
        <span className="appearance__label" id="permission-global-label">
          所有 Bot 的硬上限
        </span>
        {/*
          三个选项复用 Bot 表单那一格（.bot-tier / .bot-tier__option）：
          同一件事在两个地方长得一样，用户不必重新学一遍"哪档更宽"。
          aria-pressed 让读屏念得出当前档——颜色不是唯一的信息载体。
        */}
        <div className="bot-tier" role="group" aria-labelledby="permission-global-label" data-testid="settings-permission-tier">
          {BOT_TIER_OPTIONS.map((option) => {
            const active = current === option.value;
            return (
              <button
                key={option.value}
                type="button"
                className={`bot-tier__option${active ? " bot-tier__option--active" : ""}`}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => void apply(option.value)}
                data-testid={`settings-permission-${option.value}`}
              >
                <span className="bot-tier__label">{option.label}</span>
                <span className="bot-tier__hint">{option.hint}</span>
              </button>
            );
          })}
        </div>

        {/*
          「完全」单独一句警示：这一档不再把"工作区"当边界。
          只描述真的会发生的事——越界访问仍然每次弹审批，所以别写成"完全不受限制"，
          那样用户会因为"和我看到的不一样"而不再信这条提示。
          用 .note--danger 而不是复用 Bot 表单的 .bot-tier__cap：危险和解释不是一类，
          但方块尺寸要和本面板的注释一致（见 47-system.css 的 .note）。
        */}
        {current === "full" ? (
          <p className="note note--danger" role="status" data-testid="settings-permission-warn">
            完全档能让它访问工作区以外的路径（每次越界仍会问你一次），也能对这台机器执行任意命令。
          </p>
        ) : null}

        <p className="note" data-testid="settings-permission-note">
          这是宿主的硬上限。每只 Bot 的档位只能比它更严，不能更松。
        </p>

        {/*
          来源：值对还不够，用户还要知道"这是我要的"还是"这是它自己挑的"。
          改回去之后如果分不清这两件事，他没法确认自己到底改成功了没有。
        */}
        <p className="bot-tier__ceiling permission__source" data-testid="settings-permission-source">
          {settings === null
            ? "正在读取宿主的全局档位…"
            : `当前来源：${settings.source === "config" ? "你设置的" : "默认值"}`}
        </p>

        {/*
          没消息就不渲染这一行：以前这里是个常驻的空 <p>（min-height: 20px），
          默认态下「当前来源」下面凭空多出约 27px 空白，看起来像少了一行内容。
          状态本身也是"解释一句"，用 .note；失败只是换成危险色，不再另起一套样式。
        */}
        {status === null ? null : (
          <p
            className={`note${status.tone === "bad" ? " note--danger" : ""}`}
            role="status"
            data-testid="settings-permission-status"
          >
            {status.text}
          </p>
        )}
      </div>
    </section>
  );
}
