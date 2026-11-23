import { useEffect, useState } from "react";
import type { AgentPolicy } from "@hibot/protocol";
// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import {
  TOOL_ACTION_LABELS,
  formatBudgetUsd,
  formatUsageTokens,
  toolActionLabel,
} from "@hibot/protocol/pure";
import { BOT_TIER_OPTIONS } from "../../../lib/agents.js";
import { errorText } from "../../../lib/error.js";
import { EmptyState, ErrorState, Skeleton } from "../../../components/feedback.js";
import "./policy-section.css";

/**
 * 「公司策略」区（M4）：只读展示 IT 下发的策略。
 *
 * 为什么必须有这一段：策略是 host 里一个用户改不了的 policy.json，它决定"哪些工具
 * 这个同事用不了、只能用哪几个模型、花多少钱、档位最高到哪"。以前这些限制只在
 * 请求被拒的那一刻才显形——用户点了一个禁用工具，得到一句"被公司策略拒绝"，
 * 但他并不知道公司到底禁了什么、还有哪些地方被卡。**限制可以被碰到，就必须能被看见**。
 *
 * 为什么是只读：这份文件由 IT 放，界面上连一个"编辑"入口都不该有。
 * 给了入口就是在暗示"你能改公司的规定"，而真点下去只会失败。
 *
 * 四态必须分开（这是这个项目反复踩的假态）：读失败**绝不能**画成"没有策略"——
 * 那会让用户以为公司根本没限制他，然后放心去点一个已经被禁的工具。
 */
export type PolicyLoad =
  | { kind: "loading" }
  | { kind: "error"; detail: string }
  | { kind: "ready"; policy: AgentPolicy };

/**
 * 工具名 → 人话。
 *
 * 词表来自协议（审批卡、工具卡、会话摘要共用同一本账），但没登记的（插件、自定义工具）
 * **原样显示**：toolActionLabel 对它们给的是通用动词「调用工具」，一排禁用项要是全叫
 * 「调用工具」，用户看不出到底禁掉了哪几个，也就没法去申请豁免。
 */
function toolLabel(toolName: string): string {
  return TOOL_ACTION_LABELS[toolName] === undefined ? toolName : toolActionLabel(toolName);
}

/** 档位的中文名。值和 Bot 设置里那一排是同一套（lib/agents.ts），不在这里再抄一份 */
function tierLabel(tier: NonNullable<AgentPolicy["tierCeiling"]>): string {
  return BOT_TIER_OPTIONS.find((option) => option.value === tier)?.label ?? tier;
}

/**
 * 预算上限里**真的被限制**的那几项。
 *
 * 逐项判 null 而不是"有就整块显示"：上限常常只设 token 或只设金额，
 * 把没设的那项写成 0 会让人以为配额是零。三项全 null 时返回空数组，
 * 由调用点说一句「不限制」。
 */
function budgetParts(cap: AgentPolicy["budgetCap"]): string[] {
  if (cap === null) return [];
  const parts: string[] = [];
  if (cap.dailyTokens !== null) parts.push(`每天 ${formatUsageTokens(cap.dailyTokens)} tokens`);
  if (cap.dailyUsd !== null) parts.push(`每天 ${formatBudgetUsd(cap.dailyUsd)}`);
  if (cap.taskTokens !== null) parts.push(`单个任务 ${formatUsageTokens(cap.taskTokens)} tokens`);
  return parts;
}

/**
 * 一项锁定内容。
 *
 * 三项信息是缺一不可的：**锁的是什么**（label）、**限制成什么样**（value）、
 * **为什么它在这儿**（why）。只报前两项时，用户看到"不能运行命令"只会去问 IT；
 * 补一句来源，他至少知道自己该申请哪一条。
 */
function LockedItem({
  label,
  value,
  why,
  testId,
}: {
  label: string;
  value: string;
  why: string;
  testId: string;
}): React.JSX.Element {
  return (
    <li className="policy__item" data-testid={testId}>
      <span className="policy__label">{label}</span>
      <span className="policy__value">{value}</span>
      <span className="policy__why">{why}</span>
    </li>
  );
}

/**
 * 有策略时的那一块：一句结论 + 四项证据。
 *
 * 四项**始终全列**，没限制的那项写「不限制」而不是藏起来：藏起来的话，
 * 用户分不清"公司没限制这一项"和"这一项我没想到要查"，而这两件事的后果完全不同。
 */
function LockedPolicy({ policy }: { policy: AgentPolicy }): React.JSX.Element {
  const budget = budgetParts(policy.budgetCap);
  return (
    <>
      <p className="policy__lede" data-testid="policy-locked">
        这台机器的部分设置由管理员锁定
      </p>

      {/*
        策略文件读不出来时宿主会锁成只读并带上原因（见 host/src/policy.ts 的 lockDown）。
        这句话必须显示：不显示的话，用户"为什么突然只能看了"就没有答案，
        而这一区里面板本来该解释的就是这件事。
      */}
      {policy.error === null ? null : (
        <p className="note note--danger" data-testid="policy-file-error" role="status">
          策略文件读不出来（{policy.error}），这台机器已按最严的设置先锁住。
        </p>
      )}

      <ul className="policy__items">
        <LockedItem
          testId="policy-disabled-tools"
          label="不能用的工具"
          value={
            policy.disabledTools.length === 0
              ? "不限制"
              : policy.disabledTools.map((name) => toolLabel(name)).join("、")
          }
          why="这些工具不会出现在这个同事能用的名单里"
        />
        <LockedItem
          testId="policy-model-allowlist"
          label="只能用的模型"
          value={policy.modelAllowlist.length === 0 ? "不限制" : policy.modelAllowlist.join("、")}
          why="名单外的模型，宿主会直接拒绝"
        />
        <LockedItem
          testId="policy-budget"
          label="用量上限"
          value={budget.length === 0 ? "不限制" : budget.join(" · ")}
          why="和你自己设的上限取更严的那个"
        />
        <LockedItem
          testId="policy-tier"
          label="最高档位"
          value={policy.tierCeiling === null ? "不限制" : tierLabel(policy.tierCeiling)}
          why="每个同事的档位只能比它更严，不能更松"
        />
      </ul>
    </>
  );
}

/**
 * 视图（纯 props，不碰 fetch）。
 *
 * 单独拆出来是为了能被直接渲染做单测：这个仓库没有 jsdom，四态只靠真机 E2E 兜的话，
 * "读失败不许画成没有策略"这条最要紧的规则就没有便宜的防线了。
 * 与 memory-panel 的 MemoryPanelView 同一条理由。
 */
export function PolicySectionView({
  load,
  onRetry,
}: {
  load: PolicyLoad;
  onRetry: () => void;
}): React.JSX.Element {
  return (
    <section className="system policy" aria-labelledby="policy-title" data-testid="policy-section">
      <h3 className="system__title" id="policy-title">
        公司策略
      </h3>

      {load.kind === "loading" ? (
        // 加载中只说"正在来"，不先说"没有"也不先说"失败"（见 components/feedback.tsx 的三态）
        <Skeleton lines={4} label="正在读公司策略" testId="policy-skeleton" />
      ) : load.kind === "error" ? (
        // 读失败自成一态，带原因与重试。这一条是整个区最不能弄反的：
        // 把失败画成"没有策略"，用户会以为公司对他没有限制
        <ErrorState
          title="没能读到公司策略"
          detail={load.detail}
          onRetry={onRetry}
          testId="policy-error"
          retryTestId="policy-retry"
        />
      ) : load.policy.locked ? (
        <LockedPolicy policy={load.policy} />
      ) : (
        // 没有策略是好事，不是警告：安静一句话就够，不用红黄、不盖警示框
        <EmptyState
          title="这台机器上没有公司策略，所有设置都由你自己决定"
          testId="policy-empty"
        />
      )}
    </section>
  );
}

/**
 * 宿主回的错误说明（RFC 9457 的 detail）。
 *
 * 直接甩 "HTTP 500" 等于什么都没说；与 lib/client.ts、memory-api.ts 同一口径。
 */
async function failureDetail(res: Response): Promise<string> {
  const body = await res.text();
  try {
    // as: 只读一个可选字段，读不到就退回原文
    return (JSON.parse(body) as { detail?: string }).detail ?? body;
  } catch {
    return body;
  }
}

/**
 * 读宿主当前生效的策略。
 *
 * 不走 lib/client.ts：那是所有人共用的门面，而这一区只要一条只读路由，
 * 面板已经把 origin/token 握在手里（与 memory-api.ts 同一条取舍）。
 */
async function fetchPolicy(origin: string, token: string): Promise<AgentPolicy> {
  const res = await fetch(`${origin}/v1/policy`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error((await failureDetail(res)) || `HTTP ${res.status}`);
  // as: 响应形状由 @hibot/protocol 的 AgentPolicy 定义，宿主回的正是它
  return (await res.json()) as AgentPolicy;
}

/**
 * 「公司策略」区。状态自己拉，不往 SettingsPanel 抬：整个应用只有这里读策略。
 *
 * 为什么 props 是 origin/token 而不是 client：挂载点由主线做，而 client.ts 那条线
 * 不归这一块改——手里有 origin/token 就够发这一条只读请求。
 */
export function PolicySection({ origin, token }: { origin: string; token: string }): React.JSX.Element {
  const [load, setLoad] = useState<PolicyLoad>({ kind: "loading" });
  /**
   * 重试 = 把计数器 +1，让下面那段 effect 再跑一次。
   *
   * 不另写一份取数函数：两份"读策略"迟早有一份忘了清错误、或者把上一次的失败留在界面上。
   */
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // 点重试先回到"正在读"：停在旧错误上，用户点完看不出到底有没有再试
    setLoad({ kind: "loading" });
    void (async () => {
      try {
        const policy = await fetchPolicy(origin, token);
        if (!cancelled) setLoad({ kind: "ready", policy });
      } catch (error) {
        // 失败必须自成一态：画成"没有策略"，用户会以为公司根本没限制他
        if (!cancelled) setLoad({ kind: "error", detail: errorText(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [origin, token, reloads]);

  return <PolicySectionView load={load} onRetry={() => setReloads((count) => count + 1)} />;
}
