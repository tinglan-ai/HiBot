import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

/** 安装进度（与 src/main/installer/install.ts 的 InstallProgress 同形） */
interface InstallProgress {
  phase: string;
  done: number;
  total: number;
  current: string;
}

/**
 * 安装器对渲染进程暴露的全部能力。
 *
 * 只有这几件事：读信息、选目录、开始安装、启动、关窗口、最小化。
 * 没有"执行任意命令"的口子——安装器的渲染进程跑的是我们自己写的界面，
 * 但它仍然是渲染进程，边界要按渲染进程来划。
 */
const api = {
  info: (): Promise<{
    mode: "install" | "uninstall";
    version: string;
    defaultDir: string;
    sourceDir: string;
    installSizeBytes: number;
    dataDir: string;
  }> => ipcRenderer.invoke("installer:info"),
  uninstall: (
    options: { deleteData: boolean },
  ): Promise<{ ok: true; installDir: string; deletesData: boolean } | { ok: false; detail: string }> =>
    ipcRenderer.invoke("installer:uninstall", options),
  pickDir: (): Promise<string | null> => ipcRenderer.invoke("installer:pick-dir"),
  checkDir: (targetDir: string): Promise<"empty" | "missing" | "occupied"> =>
    ipcRenderer.invoke("installer:check-dir", targetDir),
  start: (options: {
    targetDir: string;
    createDesktopShortcut: boolean;
    createStartMenuShortcut: boolean;
    autostart: boolean;
  }): Promise<{ ok: true; targetDir: string; exePath: string } | { ok: false; detail: string }> =>
    ipcRenderer.invoke("installer:start", options),
  launch: (): Promise<void> => ipcRenderer.invoke("installer:launch"),
  minimize: (): Promise<void> => ipcRenderer.invoke("installer:minimize"),
  close: (): Promise<void> => ipcRenderer.invoke("installer:close"),
  onProgress: (
    listener: (progress: { phase: string; done: number; total: number; current: string }) => void,
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, progress: InstallProgress): void =>
      listener(progress);
    ipcRenderer.on("installer:progress", handler);
    return () => ipcRenderer.off("installer:progress", handler);
  },
};

contextBridge.exposeInMainWorld("installer", api);
export type InstallerApi = typeof api;
