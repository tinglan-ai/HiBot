import { execFile } from "node:child_process";
import { parseScreenCapture, ScreenParseError, type ScreenCapture } from "./screen.js";
import { SCREEN_SCRIPT } from "./screen-script.js";
import { ToolError } from "./types.js";

/**
 * 跑那段 UIA 脚本的一次调用：子进程、超时、取消、错误翻译。
 *
 * 读屏（CU-1）与操作界面（CU-2）共用这一份——它们是同一段 PowerShell 的不同模式，
 * 分开写两份的结果就是两套环境变量约定、两套错误文案，然后某个模式改了参数名，
 * 另一个照旧传着旧名字，报出来的是"没有找到窗口"而不是"你把参数名改了"。
 */

export const SCREEN_TIMEOUT_MS = 10_000;

/** 这些工具只在 Windows 上有实现。别的平台直接说清楚，不假装能用。 */
export function assertScreenPlatform(): void {
  if (process.platform === "win32") return;
  throw new ToolError(
    "BAD_ARGS",
    `屏幕能力现在只支持 Windows（这里是 ${process.platform}）。macOS 要"辅助功能"授权、Linux Wayland 根本禁止模拟输入，这两条都还没做——不假装能用。`,
  );
}

export function runScreenScript(
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCREEN_SCRIPT],
      {
        // 环境变量传参：标题里可能有引号、空格、中文，走命令行参数要一路转义，走 env 一个字都不用转
        env: { ...process.env, ...env },
        timeout: timeoutMs,
        signal,
        // 不隐藏就会每读一次屏闪一个黑框——那是用户能看见的最小也最蠢的副作用
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        // 用户点了停止：这不是失败，别报成"超时了"——那句会把一次正常的中断说成故障
        if (signal.aborted) {
          reject(new ToolError("CANCELED", "屏幕操作被取消了"));
          return;
        }
        reject(toToolError(error, stderr, timeoutMs));
      },
    );
  });
}

/**
 * 把子进程的失败翻成能给人看的一句话。
 *
 * PowerShell 的错误块前面全是定位行（`+ CategoryInfo` / `+ FullyQualifiedErrorId` /
 * `At line:1 char:1`），直接整段回给模型只是噪音；第一条不带 `+` 的那行才是"哪里错了"。
 */
function toToolError(error: Error, stderr: string, timeoutMs: number): ToolError {
  if ((error as { killed?: boolean }).killed === true) {
    return new ToolError("TIMEOUT", `读屏幕超时（${timeoutMs}ms 没读完）。把 depth 或 maxNodes 调小一点再试。`);
  }
  const detail = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("+") && !line.startsWith("At line"));
  return new ToolError("BAD_ARGS", `屏幕操作失败了：${detail ?? error.message}`);
}

/** 跑一次 read 模式并解析成 ScreenCapture；解析失败当成工具错误抛出去。 */
export async function captureWindow(
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ScreenCapture> {
  let raw: string;
  try {
    raw = await runScreenScript(env, timeoutMs, signal);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("BAD_ARGS", error instanceof Error ? error.message : String(error));
  }
  try {
    return parseScreenCapture(raw);
  } catch (error) {
    if (error instanceof ScreenParseError) throw new ToolError("BAD_ARGS", error.message);
    throw new ToolError("BAD_ARGS", error instanceof Error ? error.message : String(error));
  }
}
