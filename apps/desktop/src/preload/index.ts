import { contextBridge } from "electron";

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
} satisfies HibotBridge);

export interface HibotBridge {
  readonly origin: string;
  readonly token: string;
  readonly platform: string;
}
