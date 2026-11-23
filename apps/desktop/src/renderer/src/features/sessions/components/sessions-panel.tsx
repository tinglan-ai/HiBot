import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentSummary,
  GroupSummary,
  SearchHit,
  SessionSummary,
} from "@hibot/protocol";
import { type HibotClient } from "../../../lib/client.js";
import { exportFileName, sessionTitle } from "../../../lib/sessions.js";
import { formatLastActive } from "../../../lib/time.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { ExportIcon, RenameIcon, TrashIcon } from "../../../components/ui/icons.js";
import { DelayedSkeleton, EmptyState, ErrorState } from "../../../components/feedback.js";
import { BotAvatar } from "../../bots/components/bot-avatar.js";
import { SessionSummaryLine } from "./session-summary-line.js";

/**
 * 搜索防抖。
 *
 * 每敲一个字打一次请求，宿主要拿整段关键词去扫消息表，输入框会变成慢动作；
 * 200ms 是"打完停顿一下结果就出来"的手感，再长会让人以为没反应。
 */
const SEARCH_DEBOUNCE_MS = 200;

/**
 * 命中片段：按高亮区间切成 <mark> 与纯文本。
 *
 * 用区间切文本节点，不用 dangerouslySetInnerHTML：片段是用户/模型写进库里的原文，
 * 里面完全可能有尖括号，拼成 HTML 再塞进 DOM 就是一条外部可控的注入路径。
 * 区间是**码点**下标，所以先 Array.from 再切——按 UTF-16 下标直接 slice 会把 emoji
 * 劈成两个半截代理对，显示成方块。
 */
function Snippet({ hit }: { hit: SearchHit }): React.JSX.Element {
  const chars = Array.from(hit.snippet);
  // 宿主已经按升序给好且合过重叠；这里再排一次是为了不依赖对面——
  // 导入的旧数据、将来换实现都不该让界面画出交叉的段落
  const ranges = hit.highlightRanges.toSorted((a, b) => a[0] - b[0]);
  const parts: Array<React.JSX.Element | string> = [];
  let at = 0;
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(at, Math.min(rawStart, chars.length));
    const end = Math.max(start, Math.min(rawEnd, chars.length));
    if (start > at) parts.push(chars.slice(at, start).join(""));
    if (end > start) {
      parts.push(
        <mark className="search-hit__mark" data-hl="1" key={`${start}-${end}`}>
          {chars.slice(start, end).join("")}
        </mark>,
      );
    }
    at = end;
  }
  if (at < chars.length) parts.push(chars.slice(at).join(""));
  return <span className="search-hit__snippet">{parts}</span>;
}

/**
 * 「覆盖到 3 分钟前」。
 *
 * 复用左栏那套"多久之前"的口径（用户刚在别处见过同样的说法），只是"刚刚"时不加空格：
 * 「覆盖到 刚刚」读起来像缺了字。
 */
function coveredAtLabel(createdAt: number, now: number): string {
  const when = formatLastActive(createdAt, now);
  return when === "刚刚" ? "覆盖到刚刚" : `覆盖到 ${when}`;
}

/**
 * 「对话」面板：当前 Bot 的所有会话，新的在上面（宿主已按 updatedAt 倒序返回）。
 *
 * 存在的原因：一个 Bot 会有很多话题（写周报、查日志、聊需求）。之前每个 Bot 只能有一个会话，
 * 想换话题就只能换 Bot，旧话题也找不回来。每次打开都重拉：宿主那边可能刚给会话起了标题，
 * 缓存一份只会显示旧标题。
 */
export function SessionsPanel({
  client,
  agent,
  agents,
  currentSessionId,
  focusSearch = false,
  offline = false,
  onClose,
  onSelect,
  onNew,
  onNewGroup,
  onLoaded,
  onSearchHit,
  onDeleted,
}: {
  client: HibotClient;
  agent: AgentSummary;
  /** 全部 Bot：群聊行要显示人数，搜索命中要写清是哪位同事说的 */
  agents: AgentSummary[];
  currentSessionId: string | null;
  /** 打开时把焦点放进搜索框（Ctrl+K 进来的路径）：用户的意图是"搜一句话" */
  focusSearch?: boolean;
  /** 界面认为现在断线了。写操作要据此给一句话，而不是点了没反应 */
  offline?: boolean;
  onClose: () => void;
  onSelect: (session: SessionSummary) => void;
  /** 新建对话。成功返回 null（面板自己收起来），失败返回给用户看的人话 */
  onNew: () => Promise<string | null>;
  /** 打开「新建群聊」弹层（面板先关掉，两个弹层叠着没人受得了） */
  onNewGroup: () => void;
  /** 列表拉到了：顶栏标题要靠它校正——按 agent.sessionId 恢复的会话本地手里没有对象 */
  onLoaded: (sessions: SessionSummary[]) => void;
  /** 点了搜索命中：关面板并跳到那条消息所在的会话，换会话与顶栏标题由 App 负责 */
  onSearchHit: (hit: SearchHit) => void;
  /** 删掉了一个会话。删的是当前会话时，App 负责换到下一个（或新建一个） */
  onDeleted: (sessionId: string) => Promise<void>;
}): React.JSX.Element {
  // null = 还没拉到。空数组是"确实一个都没有"，两者不能混：拉到之前说"还没有对话"是在说假话
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 正在拉列表：重试按钮要能显示"重试中…"并禁用，防止连点发出两个一样的请求 */
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  // 搜索词与结果。hits 为 null = 还没出结果，空数组 = 确实没找到：两者不能混，
  // 搜索中的那一瞬写「没找到」是在说假话
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  // 行内改名的目标与草稿。同一时刻只改一行：两行同时开输入框，用户分不清哪个回车会提交
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  // 删除确认条的目标。删会话会让聊天记录从列表里消失，点一下按钮还得再问一次
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  // 一次性的操作结果（已导出 / 失败原因）。用户取消保存不是错误，不进这里
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  // 搜索请求序号：新查询一出现就作废在飞的旧请求，旧结果不许覆盖新结果
  const searchSeqRef = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  /**
   * Ctrl+K 进来时把焦点放进搜索框。
   *
   * useDialogFocus 会把焦点给"第一个可聚焦元素"——这里恰好也是搜索框，
   * 但那是巧合：以后在它前面加一个按钮，Ctrl+K 就会落到别处。
   * 显式声明意图，两条路径就不会悄悄分叉。
   */
  useEffect(() => {
    if (!focusSearch) return;
    searchRef.current?.focus();
  }, [focusSearch]);

  /**
   * 重拉列表并把最新一份交给 App 校正顶栏标题。改名/删除之后都走它。
   *
   * 失败时**不清** sessions：把已经拉到的那份留着，比让整屏退回"正在读取对话…"
   * 更接近事实（用户看到的是上一次的真实列表，加一条错误提示与重试按钮）。
   */
  const reload = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const rows = await client.listSessions(agent.id);
      setSessions(rows);
      setError(null);
      onLoaded(rows);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [agent.id, client, onLoaded]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const trimmedQuery = query.trim();
  const searchActive = trimmedQuery !== "";

  useEffect(() => {
    // 一有输入就换号，而不是等请求发出去才换：防抖这 200ms 里旧请求正好回来时，
    // cleanup 已经清掉了定时器，但清不掉已经飞出去的响应，只有序号能挡住它。
    const seq = (searchSeqRef.current += 1);
    if (trimmedQuery === "") {
      setHits(null);
      setSearchError(null);
      setSearching(false);
      return;
    }
    setHits(null);
    setSearchError(null);
    setSearching(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const rows = await client.searchMessages(trimmedQuery, agent.id);
          if (seq !== searchSeqRef.current) return;
          setHits(rows);
        } catch (err) {
          if (seq !== searchSeqRef.current) return;
          setSearchError(errorText(err));
          setHits([]);
        } finally {
          if (seq === searchSeqRef.current) setSearching(false);
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [agent.id, client, trimmedQuery]);

  async function create(): Promise<void> {
    /*
     * 断线时不发请求，但也不禁用按钮。
     *
     * 禁用的按钮什么都不会说：用户只会觉得"点了没反应"，然后再点三次。
     * 所以按钮照旧可按，按下去给一句为什么、以及什么时候能再点。
     */
    if (offline) {
      setNotice({
        text: "现在没连上宿主，新对话建不出来。等上面的黄条消失后再点一次。",
        tone: "bad",
      });
      return;
    }
    setBusy(true);
    setNotice(null);
    const failure = await onNew();
    setBusy(false);
    // 成功就把面板收掉：对话区已经换了新会话，面板再压在上面只是挡路
    if (failure === null) onClose();
    else setError(failure);
  }

  function startRename(session: SessionSummary): void {
    setEditingId(session.id);
    setConfirmDeleteId(null);
    setNotice(null);
    // 未命名会话给空串而不是「新对话」：那是显示兜底，不是真标题，
    // 让用户先把三个兜底字删掉再打自己的，纯属添乱
    setTitleDraft(session.title ?? "");
  }

  function cancelRename(): void {
    setEditingId(null);
    setTitleDraft("");
  }

  async function commitRename(sessionId: string): Promise<void> {
    const title = titleDraft.trim();
    // 空标题不提交：宿主会拒，界面也不必为一次注定失败的请求闪一下
    if (title === "") return;
    cancelRename();
    try {
      await client.renameSession(sessionId, title);
      // 重拉而不是本地改标题：宿主的 PATCH 可能同时动 updatedAt，本地拼一份会和排序对不上
      await reload();
    } catch (err) {
      setNotice({ text: errorText(err), tone: "bad" });
    }
  }

  async function confirmDelete(): Promise<void> {
    if (confirmDeleteId === null) return;
    const sessionId = confirmDeleteId;
    setDeleting(true);
    try {
      await client.deleteSession(sessionId);
      setConfirmDeleteId(null);
      // 命中列表里可能还有被删会话的片段：删完退回会话列表，别让人点进一个不存在的会话
      setQuery("");
      await onDeleted(sessionId);
      await reload();
    } catch (err) {
      setNotice({ text: errorText(err), tone: "bad" });
    } finally {
      setDeleting(false);
    }
  }

  async function handleExport(session: SessionSummary): Promise<void> {
    setExportingId(session.id);
    setNotice(null);
    try {
      const content = await client.exportSession(session.id);
      const result = await window.hibot.saveTextFile({
        defaultName: exportFileName(session.title),
        content,
      });
      // saved=false 是用户在系统保存框里点了取消，不是错误：不提示、不报红，下次还能再点
      setNotice(result.saved ? { text: "已导出", tone: "ok" } : null);
    } catch (err) {
      setNotice({ text: errorText(err), tone: "bad" });
    } finally {
      setExportingId(null);
    }
  }

  // 时间只按打开面板这一刻算：列表不会在这里实时走动，没必要每来一个 token 重算一遍
  const now = Date.now();
  const agentNames = new Map(agents.map((a) => [a.id, a.name]));

  // ── 群成员 ────────────────────────────────────────────────
  // 加人/退群只在群聊里出现：单聊下面挂一排"群成员"会让一对一显得很奇怪
  const [memberBusy, setMemberBusy] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const currentGroup =
    sessions?.find((s) => s.id === currentSessionId && s.participants.length > 1) ?? null;
  const addable =
    currentGroup === null ? [] : agents.filter((a) => !currentGroup.participants.includes(a.id));

  // ── 群摘要 ────────────────────────────────────────────────
  /*
   * 摘要属于"这个群是什么"的元信息，所以放在这里（成员胶囊下面），**不进消息流**：
   * 消息流是对话内容，中间插一张卡片会让人以为那也是谁说的话。
   */
  const [summary, setSummary] = useState<GroupSummary | null>(null);
  const [staleCount, setStaleCount] = useState(0);
  /*
   * 两个"忙"必须分开：读摘要是免费的，生成要花一次模型调用。
   * 混成一个状态，打开面板时按钮就会闪一下"正在总结…"，用户以为钱已经花出去了。
   */
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const groupId = currentGroup?.id ?? null;
  /*
   * 「正在总结」的闸必须在 ref 里，不能只看 state。
   *
   * state 要等一次渲染才变：同一帧里的第二次点击（回车 + 点击、程序化连点）看到的
   * 还是"没在总结"，于是"更新摘要"能叠出两次模型调用——那是两份钱。ref 是同步的，
   * 第一次进来就置位，第二次直接在这里返回。
   */
  const summarizingRef = useRef(false);
  /** 当前站在哪个群：await 回来之后拿它判断这份摘要还该不该画（state 里拿到的是旧值） */
  const groupIdRef = useRef<string | null>(null);

  /**
   * 换到另一个群才去读摘要。**打开面板不生成**：生成是一次真实模型调用，
   * 不能让"翻一下对话列表"顺手花掉用户的钱。
   */
  useEffect(() => {
    groupIdRef.current = groupId;
    setSummary(null);
    setStaleCount(0);
    setSummaryError(null);
    // 上一个群还在跑的生成不该占着这个群的按钮：它的回应回来会被下面的群校验丢掉
    summarizingRef.current = false;
    setSummarizing(false);
    if (groupId === null) return;
    // 关掉面板/换群之后回来的响应一律丢掉：否则切到 A 再切到 B，A 的摘要会盖上 B 的
    let cancelled = false;
    setSummaryLoading(true);
    void (async () => {
      try {
        const res = await client.getSessionSummary(groupId);
        if (cancelled) return;
        // 归属不对就不画：宁可空着，也不把 A 的摘要写到 B 头上
        if (res.summary !== null && res.summary.sessionId !== groupId) return;
        setSummary(res.summary);
        setStaleCount(res.staleCount);
      } catch (err) {
        if (!cancelled) setSummaryError(errorText(err));
      } finally {
        if (!cancelled) setSummaryLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, groupId]);

  async function generateSummary(): Promise<void> {
    if (groupId === null || summarizingRef.current) return;
    // 同步置位，再走渲染：这一帧里点第二下也进不来
    summarizingRef.current = true;
    setSummarizing(true);
    setSummaryError(null);
    try {
      const res = await client.generateSessionSummary(groupId);
      /*
       * 一次模型调用要几秒，这段时间用户完全可能已经换了群（甚至关掉面板再打开）。
       * 回应按发起时的群校验：不是当前群就整份丢掉，别让它把 B 的面板涂成 A 的摘要。
       */
      if (groupIdRef.current !== groupId) return;
      if (res.summary !== null && res.summary.sessionId !== groupId) return;
      setSummary(res.summary);
      setStaleCount(res.staleCount);
    } catch (err) {
      // 失败只说在这个块里：摘要挂了不该把整个「对话」面板变成错误态
      if (groupIdRef.current === groupId) setSummaryError(errorText(err));
    } finally {
      summarizingRef.current = false;
      setSummarizing(false);
    }
  }

  /**
   * 自动群名里写着成员名单，成员一变它就过时了（顶栏写"群聊 · 小周、HiBot"，徽标却是 3）。
   *
   * 只改自动生成的那种（以「群聊」开头）：用户自己起的名字是他们的话，不该被系统改写。
   * 改名失败不算加人失败——人已经进群了，名字下次还能改。
   */
  async function refreshGroupTitle(session: SessionSummary): Promise<SessionSummary> {
    if (session.title === null || !session.title.startsWith("群聊")) return session;
    const names = session.participants
      .map((id) => agentById.get(id)?.name)
      .filter((name): name is string => name !== undefined);
    if (names.length === 0) return session;
    const title = Array.from(`群聊 · ${names.join("、")}`).slice(0, 100).join("");
    if (title === session.title) return session;
    try {
      return await client.renameSession(session.id, title);
    } catch {
      return session;
    }
  }

  /** 加人/退群共用：替换列表里那一行，并让 App 顶栏的群徽标跟着变 */
  function applyMemberChange(updated: SessionSummary): void {
    setSessions((rows) => rows?.map((s) => (s.id === updated.id ? updated : s)) ?? rows);
    onLoaded([updated]);
  }

  async function addMember(agentId: string): Promise<void> {
    if (currentGroup === null || agentId === "") return;
    setMemberBusy(true);
    setMemberError(null);
    try {
      const updated = await refreshGroupTitle(await client.addParticipant(currentGroup.id, agentId));
      applyMemberChange(updated);
      setNotice({ text: `已把 ${agentById.get(agentId)?.name ?? "这位同事"} 拉进群`, tone: "ok" });
    } catch (err) {
      setMemberError(errorText(err));
    } finally {
      setMemberBusy(false);
    }
  }

  async function removeMember(agentId: string): Promise<void> {
    if (currentGroup === null) return;
    setMemberBusy(true);
    setMemberError(null);
    try {
      const updated = await refreshGroupTitle(await client.removeParticipant(currentGroup.id, agentId));
      applyMemberChange(updated);
      setNotice({ text: `已请 ${agentById.get(agentId)?.name ?? "这位同事"} 退群`, tone: "ok" });
    } catch (err) {
      setMemberError(errorText(err));
    } finally {
      setMemberBusy(false);
    }
  }

  /**
   * 改「未点名时谁回」。
   *
   * 受控下拉不先本地改值：PATCH 没成功却显示新策略，用户以为改好了，下一句仍按旧策略
   * 花钱。等宿主返回最新会话再替换列表里那一行（applyMemberChange 同时校正顶栏）。
   */
  async function changeReplyPolicy(policy: "all" | "primary"): Promise<void> {
    if (currentGroup === null || (currentGroup.replyPolicy ?? "all") === policy) return;
    setMemberBusy(true);
    setMemberError(null);
    try {
      applyMemberChange(await client.setSessionReplyPolicy(currentGroup.id, policy));
    } catch (err) {
      setMemberError(errorText(err));
    } finally {
      setMemberBusy(false);
    }
  }

  /** 确认条要写出删的是哪个对话的标题；列表还没拉到时退回一句通用文案 */
  const deletingSession = sessions?.find((s) => s.id === confirmDeleteId) ?? null;

  return (
    <div className="settings" data-testid="sessions-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--sessions"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sessions-title"
        data-testid="sessions-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="sessions-title">
          对话
        </h2>
        <p className="settings__intro">
          一个话题一个对话。换话题就新开一个，聊过的都在这儿，切回去接着聊。
        </p>

        <div className="sessions__head">
          <input
            ref={searchRef}
            className="settings__input sessions__search"
            type="search"
            value={query}
            placeholder="搜这个 Bot 说过的话"
            aria-label="搜这个 Bot 说过的话"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            data-testid="session-search"
          />
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => void create()}
            disabled={busy}
            data-testid="session-new"
          >
            {busy ? "新建中…" : "+ 新建对话"}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={onNewGroup}
            disabled={agents.length < 2}
            title={agents.length < 2 ? "至少要有两个 Bot 才能组群聊" : "建一个多人群聊"}
            data-testid="session-new-group"
          >
            + 新建群聊
          </button>
        </div>

        {currentGroup === null ? null : (
          <div className="group-manage" data-testid="group-members">
            <div className="group-manage__row">
              <span className="group-manage__label">群成员</span>
              {currentGroup.participants.map((pid) => {
                const member = agentById.get(pid);
                const primary = pid === currentGroup.agentId;
                return (
                  <span className="group-chip" key={pid} data-testid="group-member-chip">
                    <span className="group-chip__name">
                      {member === undefined ? (
                        "已归档的同事"
                      ) : (
                        <>
                          <BotAvatar agent={member} size={16} />
                          <span>{member.name}</span>
                        </>
                      )}
                    </span>
                    {primary ? (
                      <span className="group-chip__tag" title="主 Bot：这个对话属于它">
                        主
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="group-chip__remove"
                        aria-label={`请 ${member?.name ?? "这位同事"} 退群`}
                        title="请它退群"
                        disabled={memberBusy}
                        onClick={() => void removeMember(pid)}
                        data-testid="group-member-remove"
                      >
                        ✕
                      </button>
                    )}
                  </span>
                );
              })}
              {addable.length === 0 ? null : (
                <select
                  className="settings__input group-manage__add"
                  value=""
                  disabled={memberBusy}
                  aria-label="加一位同事进群"
                  data-testid="group-member-add"
                  onChange={(event) => void addMember(event.target.value)}
                >
                  <option value="">+ 加人</option>
                  {addable.map((a) => (
                    <option key={a.id} value={a.id}>{`${a.emoji} ${a.name}`}</option>
                  ))}
                </select>
              )}
            </div>
            {/*
              策略单独一行：它管的是"没人被点"时的默认行为，和成员名单不是一回事。
              和加人/退群共用 memberBusy，请求在飞时不让连点出两个相反的设置。
            */}
            <div className="group-manage__row" style={{ marginTop: "var(--space-2)" }}>
              <label className="group-manage__label" htmlFor="group-reply-policy">
                未点名时
              </label>
              <select
                id="group-reply-policy"
                className="settings__input group-manage__add"
                value={currentGroup.replyPolicy ?? "all"}
                disabled={memberBusy}
                aria-describedby="group-reply-policy-hint"
                data-testid="group-reply-policy"
                onChange={(event) =>
                  void changeReplyPolicy(event.target.value as "all" | "primary")
                }
              >
                <option value="all">大家依次回</option>
                <option value="primary">只有主 Bot 回</option>
              </select>
            </div>
            {/*
              两句话分别回答两个问题：不点名时各选项什么意思、@ 点名和这里什么关系。
              挤成一段时"大家都回"和"只有主 Bot 回"混在一起，用户分不清选哪个。
            */}
            <p className="group-manage__hint" id="group-reply-policy-hint">
              不点名时：选『大家依次回』每位同事各跑一轮，更热闹也按人数花钱；选『只有主 Bot 回』一次就够。
              <br />
              <code>@</code> 点名永远优先：点了谁就只有谁回，和这里选什么无关。
            </p>
            {memberError === null ? null : (
              <div
                className="settings__status settings__status--bad"
                role="alert"
                data-testid="group-member-error"
              >
                {memberError}
              </div>
            )}
          </div>
        )}

        {/*
          群摘要：一句话 + 几条要点。"这个群聊了什么、定下了什么"——群聊几十轮之后
          这是最该先看到的东西，所以放在成员胶囊下面、会话列表上面。
          生成是一次真实模型调用，只由用户点按钮触发（打开面板不花钱）。
        */}
        {currentGroup === null ? null : (
          <section
            className="group-summary"
            aria-labelledby="group-summary-title"
            data-testid="group-summary"
          >
            {/*
              块本身要有名字。以前只有 aria-label，屏幕上有图无题：第一眼看到三行字，
              不知道它是"这个群聊了什么"还是某条消息。h3 既给视觉一个起点，
              也让读屏把 section 念成「群聊摘要」区域（aria-labelledby 指向它）。
            */}
            <h3 className="group-summary__title" id="group-summary-title" data-testid="group-summary-title">
              群聊摘要
            </h3>
            {summary === null ? (
              <p className="group-summary__lead" data-testid="group-summary-empty">
                {summaryLoading ? "正在读取摘要…" : "一句话了解这个群聊了什么"}
              </p>
            ) : (
              <>
                <p className="group-summary__text" data-testid="group-summary-text">
                  {summary.text}
                </p>
                {summary.points.length === 0 ? null : (
                  <ul className="group-summary__points">
                    {summary.points.map((point, index) => (
                      <li key={`${index}-${point}`} data-testid="group-summary-point">
                        {point}
                      </li>
                    ))}
                  </ul>
                )}
                {summary.degraded ? (
                  <p className="group-summary__note" data-testid="group-summary-degraded">
                    模型这次没按格式回，上面是它的原话。
                  </p>
                ) : null}
                <p className="group-summary__meta" data-testid="group-summary-meta">
                  <span data-testid="group-summary-covered">
                    {coveredAtLabel(summary.createdAt, now)}
                  </span>
                  {" · "}
                  {/*
                    「之后还有 N 条」是行动提示（点「更新摘要」才消失），不是普通时间戳：
                    单独一个 span 才能给它更强的字色与字号，让"该更新了"先被看见。
                  */}
                  <span
                    className={staleCount > 0 ? "group-summary__stale" : undefined}
                    data-testid="group-summary-freshness"
                  >
                    {staleCount > 0 ? `之后还有 ${staleCount} 条新的` : "已是最新"}
                  </span>
                </p>
              </>
            )}
            <div className="group-summary__actions">
              {summary === null || staleCount > 0 || summary.degraded ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void generateSummary()}
                  disabled={summarizing || summaryLoading}
                  data-testid="group-summary-generate"
                >
                  {summarizing ? "正在总结…" : summary === null ? "生成摘要" : "更新摘要"}
                </button>
              ) : null}
              {/* 花钱这件事写在按钮旁边，不让用户点完才知道 */}
              <span className="group-summary__cost">会调用一次模型</span>
            </div>
            {summaryError === null ? null : (
              <div
                className="settings__status settings__status--bad"
                role="alert"
                data-testid="group-summary-error"
              >
                {summaryError}
              </div>
            )}
          </section>
        )}

        {notice === null ? null : (
          <div
            className={`settings__status settings__status--${notice.tone}`}
            role={notice.tone === "bad" ? "alert" : "status"}
            data-testid="sessions-notice"
          >
            {notice.text}
          </div>
        )}

        {/*
          拉取失败给的是错误态 + 重试入口，不是一行红字（HIB-052）。
          债务表点名的"会话面板拉取失败也没有重试入口"就是这里：
          以前只有一句话，用户除了关掉面板再打开没有别的办法。
        */}
        {error === null ? null : (
          <ErrorState
            title="没能读到你的对话"
            detail={error}
            onRetry={() => void reload()}
            retrying={loading}
            testId="sessions-error"
            retryTestId="sessions-retry"
          />
        )}

        {confirmDeleteId === null ? null : (
          <div className="bot-confirm" role="alert" data-testid="session-delete-confirm">
            <span>
              删除「{deletingSession === null ? "这个对话" : sessionTitle(deletingSession)}」？
              删除后这个对话的聊天记录不再显示。
            </span>
            <span className="bot-confirm__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setConfirmDeleteId(null)}
                disabled={deleting}
                data-testid="session-delete-cancel"
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void confirmDelete()}
                disabled={deleting}
                data-testid="session-delete-ok"
              >
                {deleting ? "删除中…" : "删除"}
              </button>
            </span>
          </div>
        )}

        {searchActive ? (
          searchError !== null ? (
            <div className="settings__status settings__status--bad" role="alert" data-testid="search-error">
              {searchError}
            </div>
          ) : hits === null ? (
            <p className="panel__empty">{searching ? "正在搜索…" : "输入关键词，搜它说过的话"}</p>
          ) : hits.length === 0 ? (
            <p className="panel__empty" data-testid="search-empty">
              没找到。换个词试试——只搜这个 Bot 说过的内容。
            </p>
          ) : (
            <ul className="panel__list">
              {hits.map((hit) => (
                <li key={hit.messageId}>
                  <button
                    type="button"
                    className="search-hit"
                    onClick={() => onSearchHit(hit)}
                    data-testid="search-hit"
                  >
                    <Snippet hit={hit} />
                    <span className="search-hit__meta">
                      <span className="search-hit__title">{sessionTitle(hit)}</span>
                      <span className="search-hit__role">
                        {hit.role === "user"
                          ? "你"
                          : hit.role === "assistant"
                            ? (hit.authorAgentId === null
                                ? agent.name
                                : (agentNames.get(hit.authorAgentId) ?? "已归档的同事"))
                            : "系统"}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : sessions === null ? (
          /*
            首屏拉列表：超过 120ms 才画骨架（DelayedSkeleton），快的响应不闪一下。
            失败时上面已经挂着错误态（带重试），这里不能再挂骨架——
            同时说"正在读"和"没读到"只会让人不知道该等还是该点。
          */
          error === null ? (
            <DelayedSkeleton lines={3} label="正在读取对话" testId="sessions-skeleton" />
          ) : null
        ) : sessions.length === 0 ? (
          <EmptyState
            title="还没有对话"
            hint="一个话题一个对话。点上面的「新建对话」开一个。"
            testId="sessions-empty"
          />
        ) : (
          <ul className="panel__list">
            {sessions.map((session) => {
              const active = session.id === currentSessionId;
              if (editingId === session.id) {
                return (
                  <li key={session.id} className="session-item" data-testid="session-item">
                    <input
                      className="session-title-input"
                      value={titleDraft}
                      autoFocus
                      maxLength={100}
                      aria-label="对话标题"
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(event) => setTitleDraft(event.target.value)}
                      onBlur={cancelRename}
                      onKeyDown={(event) => {
                        // 中文输入法组词时的回车是"选候选"，不是提交
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void commitRename(session.id);
                        } else if (event.key === "Escape") {
                          // 必须拦住冒泡：面板自己挂着 Esc 关闭，否则"取消改名"会连面板一起关掉
                          event.stopPropagation();
                          cancelRename();
                        }
                      }}
                      data-testid="session-title-input"
                    />
                  </li>
                );
              }
              return (
                <li key={session.id}>
                  {/*
                    行内三个操作按钮只能和主按钮并列，不能塞进主按钮里（按钮不能嵌套按钮）。
                    主按钮吃掉剩余宽度，点行中间仍然是把这一行切过去——这是原来整行一个大按钮的手感。
                  */}
                  <div className={`session-item${active ? " session-item--current" : ""}`} data-testid="session-item">
                    <button
                      type="button"
                      className="session-row__main"
                      aria-current={active ? "true" : undefined}
                      onClick={() => onSelect(session)}
                    >
                      <span className="session-row__avatar" aria-hidden="true">
                        {session.participants.length > 1 ? (
                          <span className="session-row__avatar-emoji">👥</span>
                        ) : (
                          <BotAvatar agent={agent} size={26} />
                        )}
                      </span>
                      {/*
                        标题与摘要叠成两行：用户扫列表时要的是"这个会话到目前为止干了什么"，
                        标题只是一句话的缩写。没有摘要时只画标题，行高与升级前一样。
                      */}
                      <span className="session-row__text">
                        <span className="session-row__title">{sessionTitle(session)}</span>
                        <SessionSummaryLine session={session} />
                      </span>
                      {session.participants.length > 1 ? (
                        <span
                          className="session-row__group"
                          title={`群聊：${session.participants
                            .map((id) => agentNames.get(id))
                            .filter((name): name is string => name !== undefined)
                            .join("、")}`}
                          data-testid="session-group"
                        >
                          👥 {session.participants.length}
                        </span>
                      ) : null}
                      {active ? (
                        <span className="session-row__now" data-testid="session-current">
                          当前
                        </span>
                      ) : null}
                      <span className="session-row__meta">{formatLastActive(session.updatedAt, now)}</span>
                    </button>
                    <span className="session-row__actions">
                      <button
                        type="button"
                        className="session-action"
                        onClick={() => startRename(session)}
                        title="重命名"
                        aria-label={`重命名「${sessionTitle(session)}」`}
                        data-testid="session-rename"
                      >
                        <RenameIcon />
                      </button>
                      <button
                        type="button"
                        className="session-action"
                        onClick={() => void handleExport(session)}
                        disabled={exportingId !== null}
                        title="导出为 Markdown"
                        aria-label={`导出「${sessionTitle(session)}」`}
                        data-testid="session-export"
                      >
                        <ExportIcon />
                      </button>
                      <button
                        type="button"
                        className="session-action session-action--danger"
                        onClick={() => {
                          setEditingId(null);
                          setNotice(null);
                          setConfirmDeleteId(session.id);
                        }}
                        title="删除"
                        aria-label={`删除「${sessionTitle(session)}」`}
                        data-testid="session-delete"
                      >
                        <TrashIcon />
                      </button>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="settings__actions">
          <button className="btn btn--ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
