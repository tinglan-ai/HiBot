import { useEffect, useState } from "react";
import type {
  BudgetAction,
  BudgetSettings,
  BudgetStatus,
  UsageProviderGroup,
  UsageResponse,
} from "@hibot/protocol";
// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import {
  USAGE_ESTIMATE_NOTE,
  formatBudgetUsd,
  formatUsageCost,
  formatUsageTokens,
  parseBudgetLimitField,
} from "@hibot/protocol/pure";
import type { HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";

/**
 * 窗口起点：本地零点，以及往前数 n 天的本地零点。
 *
 * 用日历日加减（setDate）而不是 now - n*86400000：夏令时地区的一天不是 24 小时，
 * 减毫秒会让"近 7 天"的起点落到前一天 23 点或后一天 1 点。
 * 也不按 UTC 算——用户问的"今天"是本地的今天，UTC 那个会在晚上八点突然换天。
 */
function localMidnight(now: number, daysBack = 0): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - daysBack);
  return date.getTime();
}

interface UsageWindows {
  today: UsageResponse;
  week: UsageResponse;
  all: UsageResponse;
}

/** 预算表单里三个数字框的原始文本。空 = 不限（不是 0） */
interface BudgetForm {
  dailyTokens: string;
  dailyUsd: string;
  taskTokens: string;
}

const EMPTY_FORM: BudgetForm = { dailyTokens: "", dailyUsd: "", taskTokens: "" };

/** 从已保存的上限回填表单：null 显示成空，因为"不限"在输入框里就是空 */
function formOf(status: BudgetStatus): BudgetForm {
  return {
    dailyTokens: status.limits.dailyTokens === null ? "" : String(status.limits.dailyTokens),
    dailyUsd: status.limits.dailyUsd === null ? "" : String(status.limits.dailyUsd),
    taskTokens: status.limits.taskTokens === null ? "" : String(status.limits.taskTokens),
  };
}

/**
 * 提示条要说什么。
 *
 * 只说"超了"不够：用户得知道撞的是哪条线、现在发生了什么（被拦住还是继续跑）。
 * 数字一律用与用量区同一套格式化，两处各写一份的话，同一天会出现两种金额。
 */
function budgetBanner(status: BudgetStatus): { tone: "warn" | "danger"; text: string } | null {
  if (status.level === "none") return null;
  const amount =
    status.hit === "usd" && status.limits.dailyUsd !== null
      ? `约 ${formatUsageCost(status.usedUsd)} / 上限 ${formatBudgetUsd(status.limits.dailyUsd)}`
      : status.limits.dailyTokens !== null
        ? `${formatUsageTokens(status.usedTokens)} / 上限 ${formatUsageTokens(status.limits.dailyTokens)} tokens`
        : `约 ${formatUsageTokens(status.usedTokens)} tokens`;
  if (status.level === "warn80") {
    return {
      tone: "warn",
      text:
        status.action === "block"
          ? `今天的用量已经过了一半以上（${amount}）。到上限后会拦住新的回复，可以在下面调高。`
          : `今天的用量已经过了一半以上（${amount}）。到上限后只提醒、不拦。`,
    };
  }
  if (status.level === "warn100") {
    return {
      tone: "danger",
      text: `今天的额度用完了（${amount}）。按你的设置仍会继续跑，只是每条都会提醒。`,
    };
  }
  return {
    tone: "danger",
    text: `今天的额度用完了（${amount}）。新的回复会被拦住，直到你调高上限或等到明天。`,
  };
}

/**
 * 「用量」区。
 *
 * 回答三个问题：今天 / 近 7 天 / 一共花了多少，以及哪个 Bot 最贵。
 * 数据全部来自宿主（/v1/usage），渲染器不自己算钱——单价表在协议里，
 * 但"哪条用量按哪档单价"只有宿主说了算，两处各算一遍迟早对不上。
 *
 * 三个口径各请求一次而不是拉全部再前端切片：宿主那边的窗口过滤走索引，
 * 而"全部"可能横跨一年，拉回来再筛是白搬数据。
 *
 * 这一区还管**上限**（M3「预算」）：默认全都不限，用户填了才设；判定由宿主做
 * （GET /v1/budget 的 level），界面不自己乘比例——否则会出现"这里写 95%、
 * 发出去却被拦住"。
 */
export function UsageSection({ client }: { client: HibotClient }): React.JSX.Element {
  const [data, setData] = useState<UsageWindows | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [budget, setBudget] = useState<BudgetStatus | null>(null);
  const [form, setForm] = useState<BudgetForm>(EMPTY_FORM);
  const [action, setAction] = useState<BudgetAction>("block");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const now = Date.now();
      try {
        const [todayUsage, weekUsage, allUsage, status] = await Promise.all([
          client.getUsage({ from: localMidnight(now), groupBy: "day" }),
          // 近 7 天含今天：往前数 6 天，不是 7 天，否则"近 7 天"会跨到第 8 天去
          client.getUsage({ from: localMidnight(now, 6), groupBy: "day" }),
          // 表格要的是"哪个 Bot 最贵"，所以这一条按 Bot 分组；窗口是全部
          client.getUsage({ groupBy: "agent" }),
          // 预算与上面三个一起拉：分成两次会让提示条比数字晚一拍出现，看着像卡了一下
          client.getBudget(),
        ]);
        if (cancelled) return;
        setData({ today: todayUsage, week: weekUsage, all: allUsage });
        setBudget(status);
        setForm(formOf(status));
        setAction(status.action);
        setError(null);
      } catch (cause) {
        if (!cancelled) setError(errorText(cause));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  /** 三个框各解析一次；有一个不对就不许保存（半套上限比没有上限更难理解） */
  const save = async (): Promise<void> => {
    const dailyTokens = parseBudgetLimitField(form.dailyTokens);
    if (!dailyTokens.ok) return setNote({ text: dailyTokens.reason, tone: "bad" });
    const dailyUsd = parseBudgetLimitField(form.dailyUsd);
    if (!dailyUsd.ok) return setNote({ text: dailyUsd.reason, tone: "bad" });
    const taskTokens = parseBudgetLimitField(form.taskTokens);
    if (!taskTokens.ok) return setNote({ text: taskTokens.reason, tone: "bad" });

    const next: BudgetSettings = {
      limits: { dailyTokens: dailyTokens.value, dailyUsd: dailyUsd.value, taskTokens: taskTokens.value },
      action,
    };
    setSaving(true);
    setNote(null);
    try {
      const status = await client.saveBudget(next);
      // 用宿主算好的那份回填：刚撞线的会立刻从 blocked 掉回 warn80，用户当场看到生效
      setBudget(status);
      setForm(formOf(status));
      setAction(status.action);
      setNote({ text: "已保存", tone: "ok" });
    } catch (cause) {
      setNote({ text: errorText(cause), tone: "bad" });
    } finally {
      setSaving(false);
    }
  };

  const empty = data !== null && data.all.total.totalTokens === 0;
  const banner = budget === null ? null : budgetBanner(budget);

  return (
    <section className="system" aria-labelledby="usage-title" data-testid="settings-usage">
      <h3 className="system__title" id="usage-title">
        用量
      </h3>

      {error === null ? null : (
        <p className="settings__error" role="alert" data-testid="usage-error">
          读不到用量：{error}
        </p>
      )}

      {banner === null ? null : (
        // 黄 = 还有余地（80%），红 = 已经到顶/被拦住；颜色之外还有文字，色盲也读得懂
        <p
          className={`usage__banner usage__banner--${banner.tone}`}
          role={banner.tone === "warn" ? "status" : "alert"}
          data-testid="usage-budget-banner"
        >
          {banner.text}
        </p>
      )}

      {error !== null ? null : data === null ? (
        <p className="settings__hint">正在读用量…</p>
      ) : empty ? (
        // 空态给一句人话而不是三个 0：0 看起来像"统计坏了"，而这里只是还没有人用过
        <p className="settings__hint" data-testid="usage-empty">
          还没有用量记录，和 Bot 聊一句就会有。
        </p>
      ) : (
        <>
          <ul className="usage__stats">
            <UsageStat label="今天" usage={data.today} testId="usage-today" />
            <UsageStat label="近 7 天" usage={data.week} testId="usage-week" />
            <UsageStat label="全部" usage={data.all} testId="usage-all" />
          </ul>

          <div className="usage__section-title">按 Bot</div>
          {data.all.groups.length === 0 ? (
            <p className="settings__hint">这段时间没有按 Bot 的数据。</p>
          ) : (
            <ul className="usage__agents" data-testid="usage-agents">
              {data.all.groups.map((group) => (
                <li className="usage__agent" data-testid="usage-agent" key={group.key}>
                  <span className="usage__agent-name">{group.label}</span>
                  <span className="usage__agent-tokens">{formatUsageTokens(group.totalTokens)} tokens</span>
                  <span className="usage__agent-cost" data-testid="usage-agent-cost">
                    ≈ {formatUsageCost(group.costUsd)}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div className="usage__section-title usage__section-title--spaced">按网关</div>
          {data.all.byProvider.length === 0 ? (
            <p className="settings__hint" data-testid="usage-by-provider-empty">
              还没有按网关的数据。
            </p>
          ) : (
            <UsageProviderTable rows={data.all.byProvider} />
          )}
        </>
      )}

      {/*
        预算编辑。放在数字下面：用户是先看到"今天花了不少"才想到该设一道闸的。
        没拉到设置时整块不画——空表单看起来像"全都不限"，而真实设置可能不是这样，
        照着它点一次保存就会把用户原来的上限抹掉。
      */}
      {budget === null ? null : (
        <div className="usage__budget" data-testid="usage-budget">
          <div className="usage__section-title">每日上限</div>
          <p className="settings__hint">
            留空 = 不限。默认就是全都不限，想设才填。上限按网关返回的 usage 估算，不是你账单上的数。
          </p>

          <label className="settings__field">
            <span className="settings__label">每天最多 tokens</span>
            <input
              className="settings__input"
              inputMode="numeric"
              autoComplete="off"
              placeholder="不限"
              value={form.dailyTokens}
              onChange={(event) => setForm((f) => ({ ...f, dailyTokens: event.target.value }))}
              data-testid="budget-daily-tokens"
            />
          </label>

          <label className="settings__field">
            <span className="settings__label">每天最多花费（美元）</span>
            <input
              className="settings__input"
              inputMode="decimal"
              autoComplete="off"
              placeholder="不限"
              value={form.dailyUsd}
              onChange={(event) => setForm((f) => ({ ...f, dailyUsd: event.target.value }))}
              data-testid="budget-daily-usd"
            />
          </label>

          <label className="settings__field">
            <span className="settings__label">单个后台任务最多 tokens</span>
            <input
              className="settings__input"
              inputMode="numeric"
              autoComplete="off"
              placeholder="不限"
              value={form.taskTokens}
              onChange={(event) => setForm((f) => ({ ...f, taskTokens: event.target.value }))}
              data-testid="budget-task-tokens"
            />
          </label>

          {/*
            超限行为用两个 radio 而不是下拉：只有两选一，平铺出来能一眼看到代价，
            而且原生 radio 自带键盘与读屏语义（方向键切换）。
          */}
          <div className="usage__budget-actions" role="radiogroup" aria-label="到上限时怎么办">
            <label className="settings__field settings__field--check">
              <input
                type="radio"
                className="settings__checkbox"
                name="budget-action"
                checked={action === "block"}
                onChange={() => setAction("block")}
                data-testid="budget-action-block"
              />
              <span>
                <span className="settings__label">拦住这一轮</span>
                <span className="settings__hint">到上限后不发模型请求，这条回复会失败，可以调高后重新生成。</span>
              </span>
            </label>
            <label className="settings__field settings__field--check">
              <input
                type="radio"
                className="settings__checkbox"
                name="budget-action"
                checked={action === "warn"}
                onChange={() => setAction("warn")}
                data-testid="budget-action-warn"
              />
              <span>
                <span className="settings__label">只提醒，继续跑</span>
                <span className="settings__hint">适合长任务：它不会因为超限半路停下，你要自己盯着。</span>
              </span>
            </label>
          </div>

          <div className="usage__budget-save">
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => void save()}
              disabled={saving}
              data-testid="budget-save"
            >
              {saving ? "保存中…" : "保存预算"}
            </button>
            <span
              className={`usage__budget-note usage__budget-note--${note?.tone ?? "idle"}`}
              role="status"
              data-testid="budget-note"
            >
              {note?.text ?? ""}
            </span>
          </div>
        </div>
      )}

      {/* 这句话必须在场：数字是折算的，真账单在供应商那边 */}
      <p className="settings__hint usage__note" data-testid="usage-note">
        {USAGE_ESTIMATE_NOTE}
      </p>
    </section>
  );
}

/**
 * 「按网关」小表：网关 / 模型 / tokens / 估算金额 / 请求数。
 *
 * 单独做成一个纯组件（不碰 hooks、不碰 client）是为了能被直接渲染做单测：
 * 这个仓库没有 jsdom，「价不知道时写 ≈ 未知」这条规则不该只靠真机 E2E 兜着。
 *
 * 行序照宿主给的来：排序（金额从多到少）是宿主的职责，界面再排一遍就成了两处口径。
 */
export function UsageProviderTable({ rows }: { rows: readonly UsageProviderGroup[] }): React.JSX.Element {
  return (
    <>
      {/* 用真 <table>：五列里三列是数字，读屏要靠表头说明"这一列是金额" */}
      <table className="usage__providers" data-testid="usage-by-provider" aria-label="按网关的用量">
        <thead>
          <tr>
            <th scope="col">网关</th>
            <th scope="col">模型</th>
            <th scope="col">tokens</th>
            <th scope="col">估算金额</th>
            <th scope="col">请求</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr className="usage__provider" data-testid="usage-provider-row" key={row.providerId ?? "unknown"}>
              <th scope="row" className="usage__provider-name" data-testid="usage-provider-name">
                {row.providerName}
              </th>
              <td className="usage__provider-model" data-testid="usage-provider-model">
                {row.model}
              </td>
              <td className="usage__provider-tokens" data-testid="usage-provider-tokens">
                {formatUsageTokens(row.totalTokens)}
              </td>
              {/*
                金额始终显示。组里只要有型号不在价表里，就在数字后打一个星号，
                并在表下解释一句 —— **不把整组归零**：那样"各组加起来"就对不上
                页头的总计，用户会以为有一笔账没记上。不确定性用星号表达，不用 0。
              */}
              <td className="usage__provider-cost" data-testid="usage-provider-cost">
                {row.estimated
                  ? `≈ ${formatUsageCost(row.costUsd)}`
                  : `≈ ${formatUsageCost(row.costUsd)}*`}
              </td>
              <td className="usage__provider-requests" data-testid="usage-provider-requests">
                {row.requests}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.some((row) => !row.estimated) ? (
        // 带星号的行要当面解释一句：不解释的话用户不知道那个星号算不算数
        // usage__provider-note 只负责把这句话与表格、与下面的「每日上限」分开（见 49-usage.css）
        <p className="settings__hint usage__provider-note">
          带 * 的那一行里有型号不在内置价格表里，金额按默认中档单价估的（与上面总计同一套算法），
          以供应商账单为准。
        </p>
      ) : null}
    </>
  );
}

/**
 * 一个口径的合计。构成相同（token + 估算花费），所以抽出来共用一套样式与断言。
 *
 * 导出是为了单测能直接渲染这一格：6 位数（600,000）被 CSS 截成「600,000 to...」
 * 是视觉清单 #1，那个数字必须完整写进 DOM，不能被格式化层先缩掉。
 */
export function UsageStat({
  label,
  usage,
  testId,
}: {
  label: string;
  usage: UsageResponse;
  testId: string;
}): React.JSX.Element {
  return (
    <li className="usage__stat" data-testid={testId}>
      <span className="usage__stat-label">{label}</span>
      <span className="usage__stat-tokens" data-testid={`${testId}-tokens`}>
        {formatUsageTokens(usage.total.totalTokens)} tokens
      </span>
      <span className="usage__stat-cost" data-testid={`${testId}-cost`}>
        ≈ {formatUsageCost(usage.total.costUsd)}
      </span>
    </li>
  );
}
