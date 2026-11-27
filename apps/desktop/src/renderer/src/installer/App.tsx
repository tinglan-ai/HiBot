import { useCallback, useEffect, useState } from "react";

/** preload 暴露的形状（见 src/preload/installer.ts 的 InstallerApi） */
interface InstallerApi {
  info: () => Promise<{
    mode: "install" | "uninstall";
    version: string;
    defaultDir: string;
    sourceDir: string;
    installSizeBytes: number;
    dataDir: string;
  }>;
  uninstall: (
    options: { deleteData: boolean },
  ) => Promise<
    { ok: true; installDir: string; deletesData: boolean } | { ok: false; detail: string }
  >;
  pickDir: () => Promise<string | null>;
  checkDir: (targetDir: string) => Promise<"empty" | "missing" | "occupied">;
  start: (options: {
    targetDir: string;
    createDesktopShortcut: boolean;
    createStartMenuShortcut: boolean;
    autostart: boolean;
  }) => Promise<{ ok: true; targetDir: string; exePath: string } | { ok: false; detail: string }>;
  launch: () => Promise<void>;
  minimize: () => Promise<void>;
  close: () => Promise<void>;
  onProgress: (
    listener: (progress: { phase: string; done: number; total: number; current: string }) => void,
  ) => () => void;
}

declare global {
  interface Window {
    installer: InstallerApi;
  }
}

type Step = "setup" | "installing" | "done" | "uninstall-confirm" | "uninstalling" | "uninstalled";

interface Progress {
  phase: string;
  done: number;
  total: number;
  current: string;
}

/**
 * 进度文案。
 *
 * 不写"正在复制文件 128/412"——用户不关心文件数，关心的是"还要多久、有没有卡住"。
 * 所以每一步给一个动词，数字只在确实能算出百分比时才出现。
 */
/** 字节数给人看。安装器只说"约多少 MB"，不报精确到字节的数字 */
function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

const PHASE_VERB: Record<string, string> = {
  copy: "正在安置工作区…",
  shortcuts: "正在放置快捷方式…",
  registry: "正在登记到「应用」列表…",
};

export function App(): React.JSX.Element {
  const [step, setStep] = useState<Step>("setup");
  const [info, setInfo] = useState<{
    version: string;
    installSizeBytes: number;
    mode: "install" | "uninstall";
    dataDir: string;
    sourceDir: string;
  } | null>(null);
  /** 卸载时要不要连对话记录一起删。默认不删——卸载程序不等于想丢数据 */
  const [deleteData, setDeleteData] = useState(false);
  const [targetDir, setTargetDir] = useState("");
  const [desktopShortcut, setDesktopShortcut] = useState(true);
  const [startMenuShortcut, setStartMenuShortcut] = useState(true);
  const [autostart, setAutostart] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 实际装到哪了。完成屏必须把它写出来——"装好了"而不说装在哪，用户还得自己去找 */
  const [installedDir, setInstalledDir] = useState("");

  useEffect(() => {
    void (async () => {
      const loaded = await window.installer.info();
      setInfo({
        version: loaded.version,
        installSizeBytes: loaded.installSizeBytes,
        mode: loaded.mode,
        dataDir: loaded.dataDir,
        sourceDir: loaded.sourceDir,
      });
      if (loaded.mode === "uninstall") setStep("uninstall-confirm");
      setTargetDir(loaded.defaultDir);
    })();
    return window.installer.onProgress(setProgress);
  }, []);

  const pickDir = useCallback(async () => {
    const picked = await window.installer.pickDir();
    if (picked !== null) setTargetDir(picked);
  }, []);

  const install = useCallback(async () => {
    setError(null);
    const state = await window.installer.checkDir(targetDir);
    if (state === "occupied") {
      setError("这个目录里已经有别的东西了。换一个空目录，或者把现有的清掉再装。");
      return;
    }
    setStep("installing");
    setProgress({ phase: "copy", done: 0, total: 0, current: "" });
    const result = await window.installer.start({
      targetDir,
      createDesktopShortcut: desktopShortcut,
      createStartMenuShortcut: startMenuShortcut,
      autostart,
    });
    if (result.ok) {
      setInstalledDir(result.targetDir);
      setStep("done");
    } else {
      setStep("setup");
      setError(result.detail);
    }
  }, [targetDir, desktopShortcut, startMenuShortcut, autostart]);

  const runUninstall = useCallback(async () => {
    setError(null);
    setStep("uninstalling");
    const result = await window.installer.uninstall({ deleteData });
    if (result.ok) {
      setStep("uninstalled");
    } else {
      setStep("uninstall-confirm");
      setError(result.detail);
    }
  }, [deleteData]);

  const percent =
    progress !== null && progress.phase === "copy" && progress.total > 0
      ? Math.round((progress.done / progress.total) * 100)
      : null;

  return (
    <div className="shell">
      <div className="titlebar">
        <div className="brand">
          <span className="brand__mark">H</span>
          <span>HiBot 安装程序</span>
        </div>
        <div className="titlebar__spacer" />
        <button
          type="button"
          className="winbtn"
          title="最小化"
          data-testid="installer-minimize"
          onClick={() => void window.installer.minimize()}
        >
          —
        </button>
        <button
          type="button"
          className="winbtn winbtn--close"
          title="关闭"
          data-testid="installer-close"
          onClick={() => void window.installer.close()}
        >
          ✕
        </button>
      </div>

      {step === "setup" ? (
        <div className="body" key="setup">
          <p className="eyebrow">安装</p>
          <h1>
            让这台电脑
            <br />
            多几位同事
          </h1>
          <p className="lede">
            HiBot 是一支跑在你自己电脑上的 AI 团队。文件、记忆和密钥都留在本机，不会上传到别人的服务器。
          </p>

          <div className="panel">
            <label className="panel__label" htmlFor="target">
              安装位置
            </label>
            <div className="patrol">
              <input
                id="target"
                className="path"
                data-testid="installer-path"
                value={targetDir}
                spellCheck={false}
                onChange={(event) => setTargetDir(event.target.value)}
              />
              <button
                type="button"
                className="btn"
                data-testid="installer-browse"
                onClick={() => void pickDir()}
              >
                浏览…
              </button>
            </div>
            <div className="checks">
              <label className="check">
                <input
                  type="checkbox"
                  data-testid="installer-desktop"
                  checked={desktopShortcut}
                  onChange={(event) => setDesktopShortcut(event.target.checked)}
                />
                桌面快捷方式
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  data-testid="installer-startmenu"
                  checked={startMenuShortcut}
                  onChange={(event) => setStartMenuShortcut(event.target.checked)}
                />
                开始菜单
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  data-testid="installer-autostart"
                  checked={autostart}
                  onChange={(event) => setAutostart(event.target.checked)}
                />
                开机自启
              </label>
            </div>
          </div>

          {error === null ? null : (
            <p className="error" role="alert" data-testid="installer-error">
              {error}
            </p>
          )}

          <div className="foot">
            <span className="meta" data-testid="installer-current-version">
              版本 {info?.version ?? "—"}
              {info === null ? null : ` · 需要约 ${formatSize(info.installSizeBytes)} 磁盘空间`}
            </span>
            <button
              type="button"
              className="btn btn--primary"
              data-testid="installer-start"
              onClick={() => void install()}
              disabled={targetDir.trim() === ""}
            >
              安装
            </button>
          </div>
        </div>
      ) : null}

      {step === "installing" ? (
        <div className="body" key="installing">
          <p className="eyebrow">安装中</p>
          <p className="progress-head">
            {progress === null ? "准备中…" : (PHASE_VERB[progress.phase] ?? "正在安置…")}
          </p>
          <p className="verb">
            {percent === null ? "这一步很快，通常几秒。" : `已完成 ${percent}%`}
          </p>
          <div
            className="track"
            role="progressbar"
            aria-valuenow={percent ?? undefined}
            aria-valuemin={0}
            aria-valuemax={100}
            data-testid="installer-progress"
          >
            <div
              className="track__fill"
              style={percent === null ? { width: "38%" } : { width: `${percent}%` }}
            />
            {percent === null ? <div className="track__shine" /> : null}
          </div>
          <p className="filename">{progress?.current ?? ""}</p>
        </div>
      ) : null}

      {step === "uninstall-confirm" ? (
        <div className="body body--center" key="uninstall-confirm">
          <p className="eyebrow">卸载</p>
          <h1>要卸载 HiBot 吗</h1>
          <p className="lede">
            程序文件和快捷方式会被删除。你的对话记录、Bot 和记忆默认「保留」在本地，
            以后重新装回来还能接上。
          </p>
          <div className="installed" data-testid="uninstall-install-dir">
            <span className="installed__label">安装位置</span>
            <span className="installed__path">{info?.sourceDir ?? ""}</span>
          </div>
          <label className="check check--danger">
            <input
              type="checkbox"
              data-testid="uninstall-delete-data"
              checked={deleteData}
              onChange={(event) => setDeleteData(event.target.checked)}
            />
            同时删除我的对话记录与 Bot 数据（{info?.dataDir ?? ""}）
          </label>
          {error === null ? null : (
            <p className="error" role="alert" data-testid="installer-error">
              {error}
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn--danger"
              data-testid="uninstall-start"
              onClick={() => void runUninstall()}
            >
              卸载
            </button>
            <button
              type="button"
              className="btn"
              data-testid="installer-close-2"
              onClick={() => void window.installer.close()}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {step === "uninstalling" ? (
        <div className="body body--center" key="uninstalling">
          <p className="progress-head">正在卸载…</p>
          <p className="verb">删除快捷方式与注册表，程序目录会在它退出后清理。</p>
          <div className="track">
            <div className="track__fill" style={{ width: "55%" }} />
            <div className="track__shine" />
          </div>
        </div>
      ) : null}

      {step === "uninstalled" ? (
        <div className="body body--center" key="uninstalled">
          <div className="done-mark" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path
                d="M4 12.5 9.5 18 20 6.5"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h1>已卸载</h1>
          <p className="lede">
            {deleteData
              ? "程序和你选中的那份数据都已经删除。"
              : `程序已删除。对话记录与 Bot 数据还留在 ${info?.dataDir ?? "本地数据目录"}，想彻底清掉可以直接删那个文件夹。`}
          </p>
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              data-testid="uninstall-finish"
              onClick={() => void window.installer.close()}
            >
              关闭
            </button>
          </div>
        </div>
      ) : null}

      {step === "done" ? (
        <div className="body body--center" key="done">
          <div className="done-mark" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path
                d="M4 12.5 9.5 18 20 6.5"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h1>装好了</h1>
          <p className="lede">
            {desktopShortcut ? "桌面上已经有 HiBot 的快捷方式。" : "可以从开始菜单找到 HiBot。"}
            第一次打开会让你选一个网关、填一把密钥，然后就能用了。
          </p>
          <div className="installed" data-testid="installer-installed-at">
            <span className="installed__label">安装位置</span>
            <span className="installed__path">{installedDir}</span>
          </div>
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              data-testid="installer-launch"
              onClick={() => void window.installer.launch()}
            >
              开始使用
            </button>
            <button
              type="button"
              className="btn"
              data-testid="installer-finish"
              onClick={() => void window.installer.close()}
            >
              关闭
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
