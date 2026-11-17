import { useEffect, useState } from "react";
import {
  USAGE_ESTIMATE_NOTE,
  formatUsageCost,
  formatUsageTokens,
  type UsageResponse,
} from "@hibot/protocol";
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

/**
 * 「用量」区。
 *
 * 回答三个问题：今天 / 近 7 天 / 一共花了多少，以及哪个 Bot 最贵。
 * 数据全部来自宿主（/v1/usage），渲染器不自己算钱——单价表在协议里，
 * 但"哪条用量按哪档单价"只有宿主说了算，两处各算一遍迟早对不上。
 *
 * 三个口径各请求一次而不是拉全部再前端切片：宿主那边的窗口过滤走索引，
 * 而"全部"可能横跨一年，拉回来再筛是白搬数据。
 */
export function UsageSection({ client }: { client: HibotClient }): React.JSX.Element {
  const [data, setData] = useState<UsageWindows | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      const now = Date.now();
      try {
        const [todayUsage, weekUsage, allUsage] = await Promise.all([
          client.getUsage({ from: localMidnight(now), groupBy: "day" }),
          // 近 7 天含今天：往前数 6 天，不是 7 天，否则"近 7 天"会跨到第 8 天去
          client.getUsage({ from: localMidnight(now, 6), groupBy: "day" }),
          // 表格要的是"哪个 Bot 最贵"，所以这一条按 Bot 分组；窗口是全部
          client.getUsage({ groupBy: "agent" }),
        ]);
        if (cancelled) return;
        setData({ today: todayUsage, week: weekUsage, all: allUsage });
        setError(null);
      } catch (cause) {
        if (!cancelled) setError(errorText(cause));
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const empty = data !== null && data.all.total.totalTokens === 0;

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
        </>
      )}

      {/* 这句话必须在场：数字是折算的，真账单在供应商那边 */}
      <p className="settings__hint usage__note" data-testid="usage-note">
        {USAGE_ESTIMATE_NOTE}
      </p>
    </section>
  );
}

/** 一个口径的合计。构成相同（token + 估算花费），所以抽出来共用一套样式与断言 */
function UsageStat({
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
