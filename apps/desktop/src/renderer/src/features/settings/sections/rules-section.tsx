import { useCallback, useEffect, useState } from "react";
import type { RuleSummary } from "@hibot/protocol";
// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import { describeCron, nextRunAfter, parseCron } from "@hibot/protocol/pure";
import { errorText } from "../../../lib/error.js";
import "./rules-section.css";

/**
 * 「定时规则」区（PRD E7）。
 *
 * 到点让它自己干活：宿主新建一个会话、把那句话发出去、跑一整轮，结果进「需要你」或通知。
 * 这是"AI 同事"唯一会自己开口的地方，所以这一区要回答三个问题：
 * **什么时候跑**（cron 与下一次时刻）、**上次跑成什么样**（最近结果与会话）、
 * **为什么没在跑**（用户的开关，或者我们替它关掉的原因）。
 *
 * 为什么 cron 输入框下面必须实时显示"下次运行"：cron 是一串没人能心算的东西，
 * 用户写完 5 个字段后唯一能确认"我写对了"的方式，就是看那句"明天 09:00"。
 * 少了它，写错一个字段的规则会安静地永远不跑，或者每小时跑一次烧一整天模型钱。
 */

/** 一行的编辑草稿。id 为 null = 正在新建 */
interface RuleDraft {
  id: string | null;
  agentId: string;
  name: string;
  prompt: string;
  cron: string;
  enabled: boolean;
}

/** 表单里放的 Bot（只要 id 与名字就够选） */
interface AgentOption {
  id: string;
  name: string;
}

const WEEKDAY = "日一二三四五六";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 本地零点的毫秒数 */
export function startOfLocalDay(date: Date): number {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy.getTime();
}

/** 某个时刻的"今天 09:00 / 明天 09:00 / 周三 09:00 / 12 月 1 日 09:00" */
export function formatWhen(at: Date, now: Date = new Date()): string {
  // 按日历日算而不是拿毫秒差除以 86400000：夏令时地区的一天可能是 23 或 25 小时
  const days = Math.round((startOfLocalDay(at) - startOfLocalDay(now)) / 86_400_000);
  const time = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  if (days <= 0) return `今天 ${time}`;
  if (days === 1) return `明天 ${time}`;
  if (days === 2) return `后天 ${time}`;
  // 一周之内说"周三"比说"3 月 9 日"更好认；再远就必须给日期了
  if (days < 7) return `周${WEEKDAY[at.getDay()]} ${time}`;
  return `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${time}`;
}

/** 精确到分钟的日期时间，用在"上次跑"那一行 */
function formatMoment(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return `${at.getMonth() + 1}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/**
 * cron 输入的实时预览。
 *
 * 算不出来时说清是"看不懂"还是"永远不会到"：这两件事的改法完全不同，
 * 合成一句"无效"会让用户去改根本没错的那一段。
 */
export function cronPreview(cron: string, now: Date = new Date()): { text: string; ok: boolean } {
  const spec = parseCron(cron);
  if (spec === null) {
    return { text: "这串看不懂。要 5 段：分 时 日 月 周，比如 0 9 * * * 是每天 9 点", ok: false };
  }
  const next = nextRunAfter(spec, now);
  if (next === null) {
    return { text: "这个时间永远不会到（比如 2 月 30 日），换个日子", ok: false };
  }
  // 基准时刻要和算 next 用的是同一个：拿真实"现在"去格式化一个假想时间，
  // 会显示出"今天"（过去的日子天数差是负数，被归到今天那一档）
  return { text: `下次运行：${formatWhen(next, now)}`, ok: true };
}

/** 一行里那句"上次怎么样"。跳过要给出原因，否则用户以为规则漏跑了 */
function lastResult(rule: RuleSummary): string {
  if (rule.lastStatus === null) return "还没跑过";
  const when = rule.lastRunAt === null ? "" : ` · ${formatMoment(rule.lastRunAt)}`;
  if (rule.lastStatus === "ok") return `成功${when}`;
  if (rule.lastStatus === "skipped") return `跳过（错过太久或上一轮还没跑完）${when}`;
  return `失败（连续 ${rule.failCount} 次）${when}`;
}

/** 下次运行那一格。停用的规则没有下次，算不出来的也没有——两种都如实说 */
function nextRunText(rule: RuleSummary): string {
  if (!rule.enabled) return "已停用";
  if (rule.nextRunAt === null) return "算不出下次时间";
  const at = new Date(rule.nextRunAt);
  return Number.isNaN(at.getTime()) ? "算不出下次时间" : formatWhen(at);
}

/** 宿主回的错误说明（RFC 9457 的 detail）。只甩一句 HTTP 500 等于什么都没说 */
async function failureDetail(res: Response): Promise<string> {
  const body = await res.text();
  try {
    // as: 只读一个可选字段，读不到就退回原文
    return (JSON.parse(body) as { detail?: string }).detail ?? body;
  } catch {
    return body === "" ? `HTTP ${res.status}` : body;
  }
}

async function request(
  origin: string,
  token: string,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (init?.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${origin}${path}`, {
    ...(init?.method === undefined ? {} : { method: init.method }),
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    headers,
  });
  if (!res.ok) throw new Error(await failureDetail(res));
  return res;
}

export function RulesSection({ origin, token }: { origin: string; token: string }): React.JSX.Element {
  // null = 还没拉到。空数组 = 真的一条都没有：两者不能混，否则面板一打开就说假话
  const [rules, setRules] = useState<RuleSummary[] | null>(null);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [listRes, agentsRes] = await Promise.all([
        request(origin, token, "/v1/rules"),
        request(origin, token, "/v1/agents"),
      ]);
      // as: 形状由 @hibot/protocol 的 RuleList / AgentSummary 定义，宿主回的就是它
      const list = (await listRes.json()) as { rules: RuleSummary[] };
      // as: 同上（这里只要 id 与名字，多余字段不读）
      const agentList = (await agentsRes.json()) as { agents: AgentOption[] };
      setRules(list.rules);
      setAgents(agentList.agents.map((agent) => ({ id: agent.id, name: agent.name })));
      setError(null);
    } catch (cause) {
      // 失败单独一态：画成"没有规则"，用户会以为自己刚建的规则被删了
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [origin, token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  function startCreate(): void {
    setNotice(null);
    setDraft({
      id: null,
      agentId: agents[0]?.id ?? "default",
      name: "",
      prompt: "",
      cron: "0 9 * * *",
      enabled: true,
    });
  }

  function startEdit(rule: RuleSummary): void {
    setNotice(null);
    setConfirmDeleteId(null);
    setDraft({
      id: rule.id,
      agentId: rule.agentId,
      name: rule.name,
      prompt: rule.prompt,
      cron: rule.cron,
      enabled: rule.enabled,
    });
  }

  async function save(): Promise<void> {
    if (draft === null) return;
    // 按钮的 disabled 只是提示，不是唯一防线：再校验一次，并把红字亮出来
    if (draft.name.trim() === "" || draft.prompt.trim() === "" || !cronPreview(draft.cron).ok) {
      setNotice({ text: "名字、那句话都要填，cron 也要能看懂", tone: "bad" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      if (draft.id === null) {
        await request(origin, token, "/v1/rules", {
          method: "POST",
          body: {
            agentId: draft.agentId,
            name: draft.name.trim(),
            prompt: draft.prompt.trim(),
            cron: draft.cron.trim(),
            enabled: draft.enabled,
          },
        });
      } else {
        await request(origin, token, `/v1/rules/${encodeURIComponent(draft.id)}`, {
          method: "PATCH",
          body: {
            name: draft.name.trim(),
            prompt: draft.prompt.trim(),
            cron: draft.cron.trim(),
            enabled: draft.enabled,
          },
        });
      }
      setDraft(null);
      setNotice({ text: "已保存。到点它自己会跑。", tone: "ok" });
      await reload();
    } catch (cause) {
      setNotice({ text: errorText(cause), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /** 启停：停用的规则会立刻从排期里消失，启用的会重新算下次时间 */
  async function toggle(rule: RuleSummary, enabled: boolean): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      await request(origin, token, `/v1/rules/${encodeURIComponent(rule.id)}`, {
        method: "PATCH",
        body: { enabled },
      });
      await reload();
      setNotice({ text: enabled ? `「${rule.name}」已启用` : `「${rule.name}」已停用`, tone: "ok" });
    } catch (cause) {
      setNotice({ text: errorText(cause), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /** 立即跑一次：宿主回 202 + 会话 id，这里只报"已开始"，结果在会话里看 */
  async function runNow(rule: RuleSummary): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      await request(origin, token, `/v1/rules/${encodeURIComponent(rule.id)}/run`, { method: "POST" });
      setNotice({ text: `「${rule.name}」已开始跑，去「对话」里看结果`, tone: "ok" });
      await reload();
    } catch (cause) {
      setNotice({ text: errorText(cause), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  async function remove(ruleId: string): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      await request(origin, token, `/v1/rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" });
      setConfirmDeleteId(null);
      setNotice({ text: "规则已删除", tone: "ok" });
      await reload();
    } catch (cause) {
      setNotice({ text: errorText(cause), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  const preview = draft === null ? null : cronPreview(draft.cron);

  return (
    <section className="system rules" aria-labelledby="rules-title" data-testid="settings-rules">
      <h3 className="system__title" id="rules-title">
        定时规则
      </h3>
      <p className="settings__hint rules__intro">
        到点让它自己干活。比如每天早上 9 点让它写一份昨天的工作日报——它会自己开一个新会话，跑完就在「需要你」里等你。
      </p>

      {error !== null ? (
        <div className="note note--danger" role="alert" data-testid="rules-error">
          没能读到定时规则：{error}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void reload()} disabled={loading}>
            重试
          </button>
        </div>
      ) : rules === null ? (
        <p className="settings__hint" data-testid="rules-loading">
          正在读取规则…
        </p>
      ) : rules.length === 0 ? (
        <p className="settings__hint rules__empty" data-testid="rules-empty">
          还没有定时规则。它的意思是：到点让它自己干活。比如每天早上 9 点让它写一份昨天的工作日报。
        </p>
      ) : (
        <ul className="rules__list" data-testid="rules-list">
          {rules.map((rule) => (
            <li className="rules__row" key={rule.id} data-testid="rule-row" data-paused={rule.pausedReason === null ? undefined : "true"}>
              <div className="rules__main">
                <span className="rules__name">
                  {rule.name}
                  <span className="rules__cron">{rule.cron}</span>
                </span>
                {/* 人类可读的那一句：用户在列表里核对"我设的是不是每天 9 点"靠它，不靠 cron 原文 */}
                <span className="rules__human">{describeOrDefault(rule.cron)}</span>
                <span className="rules__meta">
                  下次：{nextRunText(rule)} · {lastResult(rule)}
                </span>
                {rule.pausedReason === null ? null : (
                  <span className="rules__paused" role="alert" data-testid="rule-paused">
                    已自动暂停：{rule.pausedReason}。改好之后打开右边的开关，它会重新开始。
                  </span>
                )}
              </div>
              <div className="rules__actions">
                <label className="rules__toggle">
                  <input
                    type="checkbox"
                    className="settings__checkbox"
                    checked={rule.enabled}
                    disabled={busy}
                    onChange={(event) => void toggle(rule, event.target.checked)}
                    aria-label={`启用「${rule.name}」`}
                    data-testid="rule-enabled"
                  />
                  <span>{rule.enabled ? "启用" : "停用"}</span>
                </label>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy}
                  onClick={() => void runNow(rule)}
                  data-testid="rule-run"
                >
                  立即运行
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy}
                  onClick={() => startEdit(rule)}
                  data-testid="rule-edit"
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy}
                  onClick={() => setConfirmDeleteId(rule.id)}
                  data-testid="rule-delete"
                >
                  删除
                </button>
              </div>
              {confirmDeleteId !== rule.id ? null : (
                <div className="bot-confirm" role="alert" data-testid="rule-delete-confirm">
                  <span>删除「{rule.name}」？它以后不会再自己跑了，已经跑出来的会话不受影响。</span>
                  <span className="bot-confirm__actions">
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirmDeleteId(null)} disabled={busy}>
                      取消
                    </button>
                    <button type="button" className="btn btn--sm" onClick={() => void remove(rule.id)} disabled={busy} data-testid="rule-delete-ok">
                      删除
                    </button>
                  </span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {draft === null ? (
        <button type="button" className="btn btn--ghost btn--sm rules__add" onClick={startCreate} data-testid="rule-add">
          + 新规则
        </button>
      ) : (
        <div className="rules__form" data-testid="rule-form">
          <p className="rules__form-title">{draft.id === null ? "新建规则" : `编辑规则：${draft.name || "未命名"}`}</p>

          <label className="settings__field">
            <span className="settings__label">名字</span>
            <input
              className="settings__input"
              maxLength={40}
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 早报、周报、每日巡检"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              data-testid="rule-name"
            />
          </label>

          <label className="settings__field">
            <span className="settings__label">哪个同事来干</span>
            <select
              className="settings__input"
              value={draft.agentId}
              onChange={(event) => setDraft({ ...draft, agentId: event.target.value })}
              data-testid="rule-agent"
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>

          <label className="settings__field">
            <span className="settings__label">到点发的那句话</span>
            <textarea
              className="settings__input rules__prompt"
              rows={3}
              maxLength={2000}
              spellCheck={false}
              placeholder="例如 写一份昨天的工作日报，重点写代码改动和待办"
              value={draft.prompt}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
              data-testid="rule-prompt"
            />
          </label>

          <label className="settings__field">
            <span className="settings__label">什么时候跑（cron：分 时 日 月 周）</span>
            <input
              className="settings__input rules__cron-input"
              spellCheck={false}
              autoComplete="off"
              value={draft.cron}
              onChange={(event) => setDraft({ ...draft, cron: event.target.value })}
              data-testid="rule-cron"
            />
            {/*
              实时预览。这是用户确认"cron 写对了没有"的唯一办法：0 9 * * * 与 9 * * * *
              只差在第一个字段的位置，而那两种写法的后果差几十倍。
            */}
            <span
              className={preview?.ok === true ? "rules__preview" : "rules__preview rules__preview--bad"}
              role="status"
              data-testid="rule-cron-preview"
            >
              {preview?.text ?? ""}
            </span>
          </label>

          <label className="settings__field settings__field--check">
            <input
              type="checkbox"
              className="settings__checkbox"
              checked={draft.enabled}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
              data-testid="rule-form-enabled"
            />
            <span>
              <span className="settings__label">保存后就开始跑</span>
              <span className="settings__hint">关掉的话这条规则会存下来，但不会自己跑；随时可以在列表里打开。</span>
            </span>
          </label>

          <div className="rules__form-actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDraft(null)} disabled={busy} data-testid="rule-cancel">
              取消
            </button>
            <button type="button" className="btn btn--sm" onClick={() => void save()} disabled={busy} data-testid="rule-save">
              保存
            </button>
          </div>
        </div>
      )}

      {notice === null ? null : (
        <p className={`rules__notice rules__notice--${notice.tone}`} role="status" data-testid="rules-notice">
          {notice.text}
        </p>
      )}
    </section>
  );
}

/**
 * 列表里那句「每天 09:00」。
 *
 * cron 坏了就原样显示用户写的那串再补一句"看不懂"——直接说"无效"，他连自己在哪天手滑都不知道。
 * 永远不会到的时间（2 月 30 日）单独标出来：它和写错字段值不是一回事，改法也不同。
 */
export function describeOrDefault(cron: string): string {
  const spec = parseCron(cron);
  if (spec === null) return `看不懂的时间：${cron}`;
  const label = describeCron(cron);
  return nextRunAfter(spec, new Date()) === null ? `${label}（这个时间永远不会到）` : label;
}
