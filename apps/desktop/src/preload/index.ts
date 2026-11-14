import { contextBridge, ipcRenderer } from "electron";

/**
 * 预加载只暴露两件事：
 * 1. 宿主的 origin 与 token（从 additionalArguments 解析）
 * 2. 窗口控制能力（Electron 独有、不需要跨端复用的部分）
 *
 * 业务 RPC 一律走 HTTP/SSE，不在这里加口子（ADR-0002 / RPC 契约 §1）。
 */
function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit?.slice(prefix.length);
}

const origin = readArg("hibot-origin");
const token = readArg("hibot-token");

if (!origin || !token) {
  throw new Error("hiBot: 宿主信息缺失（preload 未收到 origin/token）");
}

contextBridge.exposeInMainWorld("hibot", {
  origin,
  token,
  platform: process.platform,
  /**
   * 把文本存到用户选的位置（导出对话）。
   *
   * 这是唯一一个"渲染器请求落盘"的通道，所以它只收文本、路径由系统保存框决定：
   * 不能让它变成绕过审批的通用写文件入口。
   */
  saveTextFile: async (input: HibotSaveTextInput): Promise<{ saved: boolean }> =>
    // as: ipcRenderer.invoke 的静态类型是 any；主进程侧固定回这个形状，见 main/index.ts
    ipcRenderer.invoke("hibot:save-text", input) as Promise<{ saved: boolean }>,
} satisfies HibotBridge);

export interface HibotSaveTextInput {
  /** 建议的文件名（不含目录）；用户可以改 */
  defaultName: string;
  content: string;
}

export interface HibotBridge {
  readonly origin: string;
  readonly token: string;
  readonly platform: string;
  saveTextFile(input: HibotSaveTextInput): Promise<{ saved: boolean }>;
}
