import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentMemory, MemoryEntry, MemoryVersion } from "@hibot/protocol";
import { MEMORY_CATEGORY_LABEL } from "@hibot/protocol/pure";
import { copyText } from "../../lib/clipboard.js";
import { errorText } from "../../lib/error.js";
import { formatLastActive } from "../../lib/time.js";
import { keepFocusInside, useDialogFocus } from "../../hooks/use-dialog-focus.js";
import { EmptyState, ErrorState, Skeleton } from "../../components/feedback.js";
import {
  deleteMemoryEntry,
  readMemory,
  readMemoryVersions,
  restoreMemory,
  saveMemory,
  searchMemory,
  type MemorySearchEntry,
} from "./memory-api.js";
import "./memory-panel.css";

/** 三个页签。默认落在「记忆」：打开面板是想看它记住了什么，不是来改文件的 */
type MemoryTab = "entries" | "edit" | "history";

/**
 * 面板此刻能看见什么。
 *
 * 三态必须分开：把"没读到"画成"还没有记忆"是最坏的一种假话——用户会以为记忆真的丢了，
 * 而实际上点一下重试就回来。所以这里用可辨识联合，而不是"空数组 + 一个可选的错误字符串"。
 */
export type MemoryLoad =
  | { kind: "loading" }
  | { kind: "error"; detail: string }
  | { kind: "ready"; memory: AgentMemory };

export type MemorySearchState =
  | { kind: "idle" }
  | { kind: "searching" }
  | { kind: "ready"; entries: MemorySearchEntry[] }
  | { kind: "error"; detail: string };

/** 保存那一行的状态。saved 也要占位：成功之后得有句话告诉用户快照留了 */
type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; detail: string };

/** 复制路径的结果。静默失败等于按钮坏了 */
type CopyState = "idle" | "ok" | "bad";

const TABS: readonly { key: MemoryTab; label: string; testId: string }[] = [
  { key: "entries", label: "记忆", testId: "memory-tab-entries" },
  { key: "edit", label: "编辑", testId: "memory-tab-edit" },
  { key: "history", label: "历史", testId: "memory-tab-history" },
];

/**
 * 「记忆」面板：一个 Bot 长期记住的东西。
 *
 * 这一层只管搬运：四个请求 + 三块状态。画法全在 MemoryPanelView 里，
 * 因为单测是 renderToStaticMarkup（没有 DOM，effect 不跑）——
 * 把取数挪进视图的 effect，就再也验不出"读失败不会画成空态"这条了。
 */
/** 路径过长时做中间省略，保留头尾可读锚点（完整路径放 title 并用于复制） */
function middleTruncatePath(fullPath: string, maxLen = 40): string {
  if (fullPath.length <= maxLen) return fullPath;
  const keepHead = 10;
  const keepTail = maxLen - keepHead - 1;
  return `${fullPath.slice(0, keepHead)}…${fullPath.slice(-keepTail)}`;
}

export function MemoryPanel({
  agentId,
  agentName,
  origin,
  token,
  onClose,
}: {
  agentId: string;
  agentName: string;
  /** 宿主 origin，形如 http://127.0.0.1:1234。由调用方传而不是读 window.hibot：好测 */
  origin: string;
  token: string;
  onClose: () => void;
}): React.JSX.Element {
  const [load, setLoad] = useState<MemoryLoad>({ kind: "loading" });
  // null = 还没拉到。历史页签据此画骨架，而不是先画「还没有历史快照」
  const [versions, setVersions] = useState<MemoryVersion[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchState, setSearchState] = useState<MemorySearchState>({ kind: "idle" });
  const searchSeq = useRef(0);

  const loadEntries = useCallback(async (): Promise<void> => {
    setLoad({ kind: "loading" });
    try {
      setLoad({ kind: "ready", memory: await readMemory(origin, token, agentId) });
    } catch (error) {
      setLoad({ kind: "error", detail: errorText(error) });
    }
  }, [agentId, origin, token]);

  const loadVersions = useCallback(async (): Promise<void> => {
    try {
      setVersions(await readMemoryVersions(origin, token, agentId));
      setVersionsError(null);
    } catch (error) {
      setVersionsError(errorText(error));
    }
  }, [agentId, origin, token]);

  /*
   * 打开就同时拉两条：历史列表在保存/回滚之后必须已经是最新的，
   * 等切到页签再拉会让用户看见"刚保存却没新快照"。面板是按需打开的，多这一条请求不心疼。
   */
  useEffect(() => {
    void loadEntries();
    void loadVersions();
  }, [loadEntries, loadVersions]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed === "") {
      searchSeq.current += 1;
      setSearchState({ kind: "idle" });
      return;
    }
    const seq = ++searchSeq.current;
    setSearchState({ kind: "searching" });
    const timer = setTimeout(() => {
      void searchMemory(origin, token, agentId, trimmed.slice(0, 200))
        .then((entries) => {
          if (searchSeq.current === seq) setSearchState({ kind: "ready", entries });
        })
        .catch((error: unknown) => {
          if (searchSeq.current === seq) setSearchState({ kind: "error", detail: errorText(error) });
        });
    }, 120);
    return () => clearTimeout(timer);
  }, [agentId, origin, searchQuery, token]);

  // 重试期间禁用按钮：连点会让两次 GET 抢着 setLoad，画出来的可能是先发那一次的结果
  const retryEntries = async (): Promise<void> => {
    setRetrying(true);
    try {
      await loadEntries();
    } finally {
      setRetrying(false);
    }
  };

  const handleSave = async (markdown: string): Promise<void> => {
    setLoad({ kind: "ready", memory: await saveMemory(origin, token, agentId, markdown) });
    // 保存会先给旧内容留一份快照：历史列表必须跟着变，否则"留了一份"只是嘴上说
    await loadVersions();
  };

  const handleRestore = async (stamp: string): Promise<void> => {
    setLoad({ kind: "ready", memory: await restoreMemory(origin, token, agentId, stamp) });
    await loadVersions();
  };

  const handleDelete = async (content: string): Promise<void> => {
    setLoad({ kind: "ready", memory: await deleteMemoryEntry(origin, token, agentId, content) });
    // 删一条也会先留快照：历史列表必须跟着变，否则"留了一份"只是嘴上说
    await loadVersions();
  };

  return (
    <MemoryPanelView
      agentName={agentName}
      load={load}
      versions={versions}
      versionsError={versionsError}
      retrying={retrying}
      onRetryEntries={() => void retryEntries()}
      onRetryVersions={() => void loadVersions()}
      onSave={handleSave}
      onRestore={handleRestore}
      onDeleteEntry={handleDelete}
      searchQuery={searchQuery}
      searchState={searchState}
      onSearchChange={setSearchQuery}
      onClose={onClose}
    />
  );
}

/**
 * 面板的样子。所有数据与动作都是 props：这条边界就是"能单测"和"只能靠 E2E"的分界。
 */
export function MemoryPanelView({
  agentName,
  load,
  versions,
  versionsError,
  retrying,
  onRetryEntries,
  onRetryVersions,
  onSave,
  onRestore,
  onDeleteEntry,
  searchQuery = "",
  searchState = { kind: "idle" },
  onSearchChange,
  onClose,
}: {
  agentName: string;
  load: MemoryLoad;
  versions: MemoryVersion[] | null;
  versionsError: string | null;
  retrying: boolean;
  onRetryEntries: () => void;
  onRetryVersions: () => void;
  onSave: (markdown: string) => Promise<void>;
  onRestore: (stamp: string) => Promise<void>;
  /** 删掉一条命中密钥判据的记忆：宿主只标不删，这一步必须由用户点 */
  onDeleteEntry: (content: string) => Promise<void>;
  searchQuery?: string;
  searchState?: MemorySearchState;
  onSearchChange?: (query: string) => void;
  onClose: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const [tab, setTab] = useState<MemoryTab>("entries");
  /** null = 编辑框跟着最近一次读回来的原文走（保存/回滚成功后要跟着换） */
  const [draft, setDraft] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  /** 正在等确认的那一版：回滚会整份覆盖文件，不能一点就动 */
  const [pendingRestore, setPendingRestore] = useState<MemoryVersion | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [copied, setCopied] = useState<CopyState>("idle");
  /** 正在删的那一条的正文。null = 没有在删 */
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // 相对时间按"打开这一刻"算一次：每条各取一个 Date.now() 会让同一屏里的时间基准不一致
  const now = Date.now();
  const memory = load.kind === "ready" ? load.memory : null;
  const dirty = memory !== null && draft !== null && draft !== memory.markdown;

  const copyPath = async (path: string): Promise<void> => {
    setCopied((await copyText(path)) ? "ok" : "bad");
  };

  const save = async (): Promise<void> => {
    if (memory === null) return;
    setSaveState({ kind: "saving" });
    try {
      await onSave(draft ?? memory.markdown);
      setDraft(null);
      setSaveState({ kind: "saved" });
    } catch (error) {
      // 草稿留在框里：存失败了还把用户改的东西擦掉，等于让他重敲一遍
      setSaveState({ kind: "error", detail: errorText(error) });
    }
  };

  const remove = async (content: string): Promise<void> => {
    setDeleting(content);
    setDeleteError(null);
    try {
      await onDeleteEntry(content);
    } catch (error) {
      // 删失败要留在面板里说清楚：静默失败会让用户以为那条密钥已经不在了
      setDeleteError(errorText(error));
    } finally {
      setDeleting(null);
    }
  };

  const restore = async (stamp: string): Promise<void> => {
    setRestoring(stamp);
    setRestoreError(null);
    try {
      await onRestore(stamp);
      setPendingRestore(null);
      // 原文换了，编辑框里的旧草稿不能再留着——否则下一次保存会把刚回滚的内容又盖回去
      setDraft(null);
      setSaveState({ kind: "idle" });
    } catch (error) {
      setRestoreError(errorText(error));
    } finally {
      setRestoring(null);
    }
  };

  return (
    <div className="settings" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--memory dialog-shell"
        role="dialog"
        aria-modal="true"
        aria-labelledby="memory-title"
        data-testid="memory-panel"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <div className="dialog-shell__head">
          <h2 className="settings__title" id="memory-title">
            记忆 · {agentName}
          </h2>
          <p className="settings__intro">
            它长期记住的东西就是这份 Markdown 文件：你能直接读、直接改，改坏了还能回滚到上一版。
          </p>

          {/*
            用 aria-pressed 的切换按钮，不用 role="tab"：真 tab 模式要配方向键与 roving tabindex，
            半套 ARIA 比不用更难用（与审批中心同一套写法）。
          */}
          <div className="approvals-tabs" role="group" aria-label="记忆视图">
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                aria-pressed={tab === item.key}
                className={`approvals-tab${tab === item.key ? " approvals-tab--active" : ""}`}
                onClick={() => setTab(item.key)}
                data-testid={item.testId}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button type="button" className="dialog-close" aria-label="关闭" data-testid="memory-close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="dialog-shell__body">

        {tab === "entries" ? (
          memory === null ? (
            <LoadFallback load={load} retrying={retrying} onRetry={onRetryEntries} />
          ) : (
            <section aria-label="记忆条目">
              <div className="memory-path">
                <code className="memory-path__value" data-testid="memory-path" title={memory.path}>
                  {middleTruncatePath(memory.path)}
                </code>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  data-testid="memory-copy-path"
                  onClick={() => void copyPath(memory.path)}
                >
                  {copied === "ok" ? "已复制" : copied === "bad" ? "复制失败" : "复制路径"}
                </button>
              </div>
              {deleteError === null ? null : (
                <p className="settings__status settings__status--bad" role="alert" data-testid="memory-delete-error">
                  没删掉：{deleteError}
                </p>
              )}
              <div className="memory-search">
                <input
                  type="search"
                  className="settings__input"
                  data-testid="memory-search"
                  aria-label="搜索记忆"
                  placeholder="搜索记忆…"
                  value={searchQuery}
                  onChange={(event) => onSearchChange?.(event.target.value)}
                />
              </div>
              {searchQuery.trim() !== "" ? (
                searchState.kind === "error" ? (
                  <p className="settings__status settings__status--bad" role="alert" data-testid="memory-search-error">
                    搜索失败：{searchState.detail}
                  </p>
                ) : searchState.kind === "ready" ? (
                  searchState.entries.length === 0 ? (
                    <EmptyState
                      title="没找到"
                      hint="换个关键词试试，或清空搜索框查看全部记忆。"
                      testId="memory-search-empty"
                    />
                  ) : (
                    <ul className="panel__list">
                      {searchState.entries.map((entry, index) => (
                        <MemoryEntryRow
                          entry={entry}
                          now={now}
                          deleting={deleting === entry.content}
                          onDelete={() => void remove(entry.content)}
                          key={`search:${entry.createdAt}:${index}`}
                        />
                      ))}
                    </ul>
                  )
                ) : (
                  <p className="settings__hint" data-testid="memory-searching">正在搜索…</p>
                )
              ) : memory.entries.length === 0 ? (
                <EmptyState
                  title="还没有记忆"
                  hint="让 Bot 记住点什么，比如「记住我用 Windows」；下次聊到相关的事它会自己带上。"
                  testId="memory-empty"
                />
              ) : (
                <ul className="panel__list">
                  {memory.entries.map((entry, index) => (
                    <MemoryEntryRow
                      entry={entry}
                      now={now}
                      deleting={deleting === entry.content}
                      onDelete={() => void remove(entry.content)}
                      key={`${entry.createdAt}:${index}`}
                    />
                  ))}
                </ul>
              )}
            </section>
          )
        ) : null}

        {tab === "edit" ? (
          memory === null ? (
            // 拿不到原文就不给编辑框：空框 + 保存 = 把记忆文件清空
            <LoadFallback load={load} retrying={retrying} onRetry={onRetryEntries} />
          ) : (
            <section aria-label="编辑记忆文件">
              <textarea
                className="memory-editor"
                data-testid="memory-editor"
                aria-label="记忆文件原文"
                value={draft ?? memory.markdown}
                onChange={(event) => {
                  setDraft(event.target.value);
                  // 一改就把上次的「已保存」撤掉：留着会让用户以为这次也存了
                  setSaveState({ kind: "idle" });
                }}
                spellCheck={false}
                rows={16}
              />
              <div className="memory-editor__foot">
                {/* 存失败要把状态行变红：灰字里混一句"没保存成功"很容易被当成"存好了" */}
                <span
                  className={`settings__status${saveState.kind === "error" ? " settings__status--bad" : ""}`}
                  role="status"
                  data-testid="memory-save-status"
                >
                  {saveText(saveState, dirty)}
                </span>
                <button
                  type="button"
                  className="btn"
                  data-testid="memory-save"
                  onClick={() => void save()}
                  disabled={saveState.kind === "saving"}
                >
                  {saveState.kind === "saving" ? "保存中…" : "保存"}
                </button>
              </div>
            </section>
          )
        ) : null}

        {tab === "history" ? (
          <section aria-label="历史快照">
            {/* 三个页签互斥，只有一块会画出来，所以错误态/骨架共用 memory-error / memory-retry / memory-skeleton 这套名字 */}
            {versionsError === null ? null : (
              <ErrorState
                title="没能读到历史快照"
                detail={versionsError}
                onRetry={onRetryVersions}
                testId="memory-error"
                retryTestId="memory-retry"
              />
            )}
            {versionsError === null && versions === null ? (
              <Skeleton lines={3} label="正在读取历史快照" testId="memory-skeleton" />
            ) : null}
            {versionsError === null && versions !== null && versions.length === 0 ? (
              <EmptyState
                title="还没有历史快照"
                hint="每保存一次记忆，宿主都会先留一份旧内容；第一次保存之后这里就有了。"
                testId="memory-history-empty"
              />
            ) : null}
            {versionsError !== null || versions === null ? null : (
              <ul className="panel__list">
                {versions.map((version) => (
                  <li className="memory-version" data-testid="memory-version" key={version.stamp}>
                    <div className="memory-version__head">
                      <span className="memory-version__time">
                        {formatLastActive(version.createdAt, now)}
                      </span>
                      <span className="memory-version__bytes">{formatBytes(version.bytes)}</span>
                    </div>
                    {pendingRestore !== null && pendingRestore.stamp === version.stamp ? (
                      <RestoreConfirm
                        dirty={dirty}
                        busy={restoring === version.stamp}
                        error={restoreError}
                        onCancel={() => {
                          setPendingRestore(null);
                          setRestoreError(null);
                        }}
                        onConfirm={() => void restore(version.stamp)}
                      />
                    ) : (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        data-testid="memory-restore"
                        disabled={restoring !== null}
                        onClick={() => {
                          setPendingRestore(version);
                          setRestoreError(null);
                        }}
                      >
                        回滚
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * 没读到原文时的两种样子：加载给骨架、失败给原因 + 重试。
 *
 * 编辑页签也用它——"读失败"和"这里什么都没有"不能混，前者说没读到，后者才敢说还没有。
 */
function LoadFallback({
  load,
  retrying,
  onRetry,
}: {
  load: MemoryLoad;
  retrying: boolean;
  onRetry: () => void;
}): React.JSX.Element {
  if (load.kind === "error") {
    return (
      <ErrorState
        title="没能读到这份记忆"
        detail={load.detail}
        onRetry={onRetry}
        retrying={retrying}
        testId="memory-error"
        retryTestId="memory-retry"
      />
    );
  }
  // 还在路上时说"还没有记忆"就是假话，只画灰条
  return <Skeleton lines={4} label="正在读取记忆" testId="memory-skeleton" />;
}

/**
 * 一条记忆：正文 + 冲突提示 + 分类 + 重要星标 + 相对时间。一行一件事，扫一眼就知道它记住了什么。
 *
 * 冲突提示排在最前（紧跟正文）：它是这一行里唯一需要用户做决定的东西，
 * 挤到最后会被时间和分类挡在视线外。
 */
function MemoryEntryRow({
  entry,
  now,
  deleting,
  onDelete,
}: {
  entry: MemoryEntry;
  now: number;
  deleting: boolean;
  onDelete: () => void;
}): React.JSX.Element {
  return (
    <li
      className={`memory-entry${entry.secret === true ? " memory-entry--secret" : ""}`}
      data-testid="memory-entry"
    >
      <span className="memory-entry__content">{entry.content}</span>
      {/*
        像密钥的条目：标红 + 给一个删除入口，**宿主不替用户删**。
        这一条留在文件里就会被注入下一轮上下文，等于把密钥发给网关。
      */}
      {entry.secret === true ? (
        <>
          <span
            className="memory-entry__secret"
            data-testid="memory-entry-secret"
            title="这条看起来是密钥。它会被带进下一轮对话，删掉更安全。"
          >
            疑似密钥
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="memory-delete-entry"
            disabled={deleting}
            onClick={onDelete}
          >
            {deleting ? "删除中…" : "删掉这条"}
          </button>
        </>
      ) : null}
      {/* 标记是宿主解析时算出来的（§5.4）：两条都留着，等用户说哪条对 */}
      {entry.conflicting === true ? (
        <span
          className="memory-entry__conflict"
          data-testid="memory-entry-conflict"
          title="两条记忆说法很接近，它们都还在。确认哪条对，把过时的那条删掉就行。"
        >
          可能和另一条冲突
        </span>
      ) : null}
      <span className="memory-badge">{MEMORY_CATEGORY_LABEL[entry.category] ?? entry.category}</span>
      {/* 星标挂在 role="img" 上才有读屏名字：裸 span 的 aria-label 会被忽略 */}
      {entry.pinned ? (
        <span className="memory-entry__pin" role="img" aria-label="重要" title="重要">
          ★
        </span>
      ) : null}
      <span className="memory-entry__time">{formatLastActive(entry.updatedAt, now)}</span>
    </li>
  );
}

/**
 * 回滚确认。
 *
 * 回滚会整份覆盖记忆文件，所以文案必须一次说清三件事：会覆盖、会留快照、还能再滚回来。
 * 单独成组件是为了能单测那句话——它是这条危险操作的唯一护栏。
 */
export function RestoreConfirm({
  dirty,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  /** 编辑框里还有没保存的改动：回滚会把草稿一起冲掉，得先说出来 */
  dirty: boolean;
  busy: boolean;
  /** 回滚失败的原因；成功时由调用方把这一块收起来 */
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}): React.JSX.Element {
  return (
    <div className="memory-confirm" role="group" aria-label="确认回滚">
      <p className="memory-confirm__text">
        会用这一版覆盖当前内容，当前内容也会留一份快照。
        {dirty ? "编辑框里还没保存的改动会丢掉。" : ""}
      </p>
      {error === null ? null : (
        <p className="settings__status settings__status--bad" role="alert">
          没回滚成功：{error}
        </p>
      )}
      <div className="memory-confirm__actions">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          data-testid="memory-restore-cancel"
          onClick={onCancel}
          disabled={busy}
        >
          取消
        </button>
        <button
          type="button"
          className="btn btn--sm"
          data-testid="memory-restore-confirm"
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? "回滚中…" : "回滚到这一版"}
        </button>
      </div>
    </div>
  );
}

/**
 * 保存状态那一句话。saved 里顺手把"留了快照"说掉：那是回滚的前提，用户得知道。
 *
 * 导出是为了单测能钉住这句文案——编辑页签在 renderToStaticMarkup 里点不到
 * （页签状态从「记忆」开始，effect 也不跑），而它是这条验收的唯一落点。
 */
export function saveText(state: SaveState, dirty: boolean): string {
  if (state.kind === "saving") return "保存中…";
  if (state.kind === "saved") return "已保存 · 留了一份历史快照";
  if (state.kind === "error") return `没保存成功：${state.detail}`;
  return dirty ? "改动还没保存" : "";
}

/** 字节数的短说法：快照大多是几 KB，写满五位数没人读得下去 */
function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} 字节` : `${(bytes / 1024).toFixed(1)} KB`;
}
