import { useEffect, useState } from "react";
import type { ImportResult } from "@hibot/protocol";
import { currentClient, type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";
import {
  currentBridge,
  loadPrefs,
  savePrefs,
  type UiPrefs,
  type UiPrefsState,
} from "../../../lib/prefs.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";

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

      {/*
        「数据」（M3：数据是我的，能拿走）。
        跟着「系统」而不是单开一个面板：导出/导入同样是"这台机器上的东西怎么活着"，
        而且这样不用动 SettingsPanel 的挂载顺序（那是别人支线的文件）。
      */}
      <DataSection />
    </section>
  );
}

/** 导出/导入通道。preload 里新加的两条 IPC，env.d.ts 的 Window 声明不归这条支线，这里按需收窄一次 */
interface DataBridge {
  saveExportFile(input: { defaultName: string; content: string }): Promise<{ saved: boolean }>;
  openTextFile(input: { extensions: string[] }): Promise<{ name: string; content: string } | null>;
  /** 诊断包：zip 由主进程取并落盘，渲染器只收结果（二进制不经过这里） */
  saveDiagnosticsBundle(): Promise<DiagnosticsSaved>;
}

/** 诊断包导出结果。取消保存是 saved:false 且没有 reason——那不是失败 */
export interface DiagnosticsSaved {
  saved: boolean;
  /** 落盘后的完整路径 */
  path?: string;
  /** 宿主给的中文原因，原样显示 */
  reason?: string;
}

/**
 * 取数据桥。取不到就返回 null：这条支线要能在"外壳还没接上"的情况下继续渲染设置面板，
 * 而不是整片白屏（和 lib/prefs.ts 的 currentBridge 一个取向）。
 */
function dataBridge(): DataBridge | null {
  if (typeof window === "undefined") return null;
  const hibot = window.hibot as unknown as Partial<DataBridge> | undefined;
  if (
    typeof hibot?.saveExportFile !== "function" ||
    typeof hibot.openTextFile !== "function" ||
    typeof hibot.saveDiagnosticsBundle !== "function"
  ) {
    return null;
  }
  return hibot as DataBridge;
}

/**
 * 诊断包导出的结果 → 界面上那一行。
 *
 * 失败时**只给宿主的那句话**：命中疑似密钥时它会说清包里哪一处踩线了，
 * 这是用户唯一能采取行动的信息（去清掉那条日志），换成"导出失败"就等于什么都没说。
 */
export function diagnosticsNote(result: DiagnosticsSaved): { text: string; tone: "ok" | "bad" } {
  if (result.saved) {
    return {
      text: result.path === undefined ? "诊断包已保存。" : `诊断包已保存到 ${result.path}`,
      tone: "ok",
    };
  }
  if (result.reason !== undefined && result.reason !== "") return { text: result.reason, tone: "bad" };
  // 没有 reason 的 saved:false 只有一种：用户在保存框里点了取消
  return { text: "没有保存（保存框被取消了）。", tone: "ok" };
}

/** 两位补零。模块级：每次点导出新建一个闭包没有意义 */
const pad2 = (value: number): string => String(value).padStart(2, "0");

/** 文件名带本地日期：导两三次之后用户要能分清哪份是哪份（同一天重复导出会由保存框自己加序号） */
function exportFileName(extension: string, now = new Date()): string {
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return `hibot-export-${stamp}.${extension}`;
}

/**
 * 导入前的那一句"这一包有什么"。
 *
 * 直接读 meta.counts：让用户在点确认之前就知道自己要把多少东西倒进来，
 * 而不是点完才发现是一份三天前的备份。
 *
 * 任务/步骤/产物三项上一轮只补在 importSummary（导入**之后**的回执）上，
 * 于是一个带着几十条任务记录的包在确认框里看起来和"只有聊天记录"的包一模一样。
 * 产物那一项为零时**不写**：它唯一的作用是提醒"这一包引用着机器上的文件，
 * 换台机器路径可能对不上"，没有产物时这句话没有信息，只会让人以为漏导了什么。
 *
 * 导出只为了单测能直接调它（本目录的 spec）：这是纯函数，口径只该有一份。
 */
/**
 * 导出成功时那句附注：带走了几张图、有没有图被跳过。
 *
 * 为什么要在**导出这一侧**说：跳过信息本来就写在包的 `meta.notes` 里，可那是给
 * **导入的人**看的；导出的人如果当场看不到，他会以为全都带走了，直到换机器才发现。
 * 这里直接从刚导出的 JSON 里读，不新增接口。
 */
export function exportNote(json: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return "";
  }
  const meta = (parsed as { meta?: unknown }).meta;
  if (typeof meta !== "object" || meta === null) return "";
  const counts = (meta as { counts?: unknown }).counts;
  const images =
    typeof counts === "object" && counts !== null && typeof (counts as { images?: unknown }).images === "number"
      ? (counts as { images: number }).images
      : 0;
  const rawNotes = (meta as { notes?: unknown }).notes;
  const notes = Array.isArray(rawNotes) ? rawNotes.filter((item): item is string => typeof item === "string") : [];
  // notes 里也有别的事（比如某张表跳过的原因），这里只要跟图有关的
  const imageNotes = notes.filter((note) => note.includes("图"));
  const parts: string[] = [];
  if (images > 0) parts.push(`含 ${images} 张图片`);
  parts.push(...imageNotes);
  return parts.length === 0 ? "" : `（${parts.join("；")}）`;
}

export function describeBundle(raw: unknown): { summary: string; error: string | null } {
  if (typeof raw !== "object" || raw === null) return { summary: "", error: "这个文件不是 HiBot 的导出包。" };
  const meta = (raw as { meta?: unknown }).meta;
  if (typeof meta !== "object" || meta === null) return { summary: "", error: "这个文件不是 HiBot 的导出包（没有 meta）。" };
  const counts = (meta as { counts?: unknown }).counts;
  if (typeof counts !== "object" || counts === null) return { summary: "", error: null };
  const pick = (key: string): number => {
    const value = (counts as Record<string, unknown>)[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const artifacts = pick("taskArtifacts");
  const artifactsLine = artifacts === 0 ? "" : `、${artifacts} 个产物`;
  // 图片只在真有的时候说：0 张时写出来等于提醒用户"你没有图"（没有信息）
  const images = pick("images");
  const imagesLine = images === 0 ? "" : `、${images} 张图片`;
  return {
    // 与 importSummary 同一套说法：用户在两处读到的是同一件事，措辞不该各变一套
    summary: `${pick("bots")} 个 Bot、${pick("sessions")} 个会话、${pick("messages")} 条消息、${pick("taskRuns")} 条任务、${pick("taskSteps")} 步${artifactsLine}${imagesLine}`,
    error: null,
  };
}

/**
 * 导入结果的人话。宿主已经按表给了数字与原因，这里只负责拼成一句能读的话。
 *
 * 任务那三个数上一轮漏了：只报 Bot/会话/消息，用户看不出"这一轮做了什么、留下了哪个文件"
 * 有没有跟着搬过来。产物路径那句也不当错误：同一台机器上再导一次时路径其实是对的，
 * 可导入端没有（也不该）去探测本地文件，所以只能说"可能对不上"。
 */
function importSummary(result: ImportResult): string {
  const imported = result.imported;
  const bots = imported["bots"] ?? 0;
  const sessions = imported["sessions"] ?? 0;
  const messages = imported["messages"] ?? 0;
  const tasks = imported["taskRuns"] ?? 0;
  const steps = imported["taskSteps"] ?? 0;
  const artifacts = imported["taskArtifacts"] ?? 0;
  const skippedTotal = result.skipped.reduce((sum, row) => sum + row.count, 0);
  // 图片单独说：它不在 imported 表里（表是库里的行，图是磁盘上的文件），
  // 混进上面那串数字会让人以为"图也算一条记录"
  const imageLine =
    result.images.imported > 0 || result.images.skipped > 0
      ? `、${result.images.imported} 张图片${result.images.skipped > 0 ? `（${result.images.skipped} 张没带进来，原因见下）` : ""}`
      : "";
  const head = `已导入 ${bots} 个 Bot、${sessions} 个会话、${messages} 条消息、${tasks} 条任务、${steps} 步、${artifacts} 个产物${imageLine}`;
  const otherMachine =
    result.artifactPathsFromOtherMachine > 0
      ? " 任务产物路径来自另一台机器，可能对不上当前的目录。"
      : "";
  if (skippedTotal === 0) return `${head}，没有跳过任何东西。${otherMachine}`;
  const reasons = result.skipped.map((row) => `${row.table} ${row.count} 项（${row.reason}）`).join("；");
  return `${head}；跳过 ${skippedTotal} 项：${reasons}${otherMachine}`;
}

interface PendingImport {
  name: string;
  content: string;
  summary: string;
}

/**
 * 「数据」小节：导出全部 / 只导出配置 / 导出审计 CSV / 导入。
 *
 * 状态自己管，不抬给父组件：整个应用只有这一处做导出导入，
 * 抬上去只会让网关表单多背几个无关字段。
 */
function DataSection(): React.JSX.Element {
  const [client] = useState<HibotClient | null>(currentClient);
  const [bridge] = useState(dataBridge);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [pending, setPending] = useState<PendingImport | null>(null);

  const disabled = busy !== null || client === null || bridge === null;

  async function exportTo(scope: "full" | "config"): Promise<void> {
    if (client === null || bridge === null) return;
    setBusy(scope);
    setStatus({ text: scope === "full" ? "正在导出全部数据…" : "正在导出配置…", tone: "ok" });
    try {
      const json = await client.exportBundle(scope);
      const note = scope === "full" ? exportNote(json) : "";
      const saved = await bridge.saveExportFile({ defaultName: exportFileName("json"), content: json });
      // 取消保存不是失败：用户自己关掉了保存框，这时候报红字会让人以为导出坏了
      setStatus(
        saved.saved
          ? { text: `已导出${note}。包里没有密钥，换台电脑导入后要重填 API Key。`, tone: "ok" }
          : { text: "没有保存（保存框被取消了）。", tone: "ok" },
      );
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(null);
    }
  }

  async function exportAudit(): Promise<void> {
    if (client === null || bridge === null) return;
    setBusy("audit");
    setStatus({ text: "正在导出审计…", tone: "ok" });
    try {
      const csv = await client.exportAuditCsv();
      const saved = await bridge.saveExportFile({ defaultName: exportFileName("csv"), content: csv });
      setStatus(saved.saved ? { text: "审计已导出（CSV 只含脱敏后的参数预览）。", tone: "ok" } : { text: "没有保存（保存框被取消了）。", tone: "ok" });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(null);
    }
  }

  /**
   * 导出诊断包。
   *
   * 走 IPC 而不是 HTTP：包是二进制 zip，让渲染器 fetch 回来的话，它得先拿到
   * 整个 arrayBuffer 再交给主进程写盘——几 MB 数据白搬两趟，还顺手给它开了
   * "读宿主二进制 + 写任意路径"两项能力。这里只等结果。
   */
  async function exportDiagnostics(): Promise<void> {
    if (bridge === null) return;
    setBusy("diagnostics");
    setStatus({ text: "正在打包诊断包…", tone: "ok" });
    try {
      setStatus(diagnosticsNote(await bridge.saveDiagnosticsBundle()));
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(null);
    }
  }

  async function pickFile(): Promise<void> {
    if (bridge === null) return;
    setBusy("pick");
    try {
      const picked = await bridge.openTextFile({ extensions: ["json"] });
      if (picked === null) {
        setBusy(null);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(picked.content);
      } catch {
        setStatus({ text: "这个文件不是合法的 JSON，可能选错了文件或者拷坏了。", tone: "bad" });
        return;
      }
      const described = describeBundle(raw);
      if (described.error !== null) {
        setStatus({ text: described.error, tone: "bad" });
        return;
      }
      // 先确认再导：这是一次会往库里写东西的操作，不该点一下按钮就发生
      setPending({ name: picked.name, content: picked.content, summary: described.summary });
      setStatus(null);
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(null);
    }
  }

  async function confirmImport(): Promise<void> {
    if (client === null || pending === null) return;
    setBusy("import");
    setStatus({ text: "正在导入…", tone: "ok" });
    try {
      const result = await client.importBundle(pending.content);
      // 补一句"左栏要重开窗口才变"：导入不会触发任何事件，界面此刻还是旧列表，
      // 不说明白的话用户会以为一条都没导进来
      setStatus({
        text: `${importSummary(result)} 新导入的 Bot 会在下次打开窗口时出现在左栏。`,
        tone: "ok",
      });
      setPending(null);
    } catch (error) {
      // 宿主已经整体回滚了：这句话必须说，否则用户会担心留下半套数据
      setStatus({ text: errorText(error), tone: "bad" });
      setPending(null);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="system__data">
      <span className="settings__label" id="system-data-label">
        数据
      </span>
      <p className="settings__hint">
        导出包是 JSON（Markdown 单会话导出在会话菜单里），别的工具也读得懂。包里<strong>没有任何密钥</strong>，换台电脑导入后要去「网关」重新填 API Key。
      </p>
      <div className="system__data-actions" role="group" aria-labelledby="system-data-label">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled={disabled}
          onClick={() => void exportTo("full")}
          data-testid="settings-export-full"
        >
          导出全部
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled={disabled}
          onClick={() => void exportTo("config")}
          data-testid="settings-export-config"
        >
          只导出配置
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled={disabled}
          onClick={() => void exportAudit()}
          data-testid="settings-export-audit"
        >
          导出审计 CSV
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled={disabled}
          onClick={() => void pickFile()}
          data-testid="settings-import"
        >
          导入…
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled={disabled}
          onClick={() => void exportDiagnostics()}
          data-testid="settings-export-diagnostics"
        >
          {busy === "diagnostics" ? "打包中…" : "导出诊断包"}
        </button>
      </div>
      <p className="settings__hint">
        诊断包是排障用的 zip：日志与本机信息，出问题时发给我们。
        <strong>不含密钥与对话内容</strong>。
      </p>
      <p
        className={`settings__status ${status === null ? "" : `settings__status--${status.tone}`}`}
        role="status"
        data-testid="settings-data-status"
      >
        {status?.text ?? ""}
      </p>

      {pending === null ? null : (
        <ImportConfirm
          tag={pending}
          busy={busy === "import"}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmImport()}
        />
      )}
    </div>
  );
}

/**
 * 导入确认层。
 *
 * 三句话必须写清：会合并、不会删、同名 Bot 会跳过。用户点「导入」时最怕的是
 * "它会不会把我现在的东西换掉"，答不上来这个问题的确认框等于没有。
 */
function ImportConfirm({
  tag,
  busy,
  onCancel,
  onConfirm,
}: {
  tag: PendingImport;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}): React.JSX.Element {
  const dialogRef = useDialogFocus<HTMLDivElement>(onCancel);

  return (
    <div className="settings" data-testid="import-backdrop" onClick={busy ? undefined : onCancel}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-title"
        data-testid="import-confirm"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
      >
        <h2 className="settings__title" id="import-title">
          导入「{tag.name}」？
        </h2>
        <p className="settings__intro">
          这里是<strong>合并</strong>：现有数据一条都不会被删，也不会被覆盖。同名 Bot 会跳过（你原来的人格不变），会话 id 撞上时会新建一份而不是改写原来那段。
        </p>
        <p className="settings__hint">
          {tag.summary === "" ? "包里有多少东西要等导入完才知道。" : `包里：${tag.summary}。`} 包里没有密钥，导入后要去「网关」重填 API Key 才能对话。
        </p>
        <div className="settings__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={onCancel}
            disabled={busy}
            data-testid="import-confirm-cancel"
          >
            取消
          </button>
          <button type="button" className="btn" onClick={onConfirm} disabled={busy} data-testid="import-confirm-ok">
            {busy ? "导入中…" : "导入"}
          </button>
        </div>
      </div>
    </div>
  );
}
