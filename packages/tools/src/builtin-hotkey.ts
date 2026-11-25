import { z } from "zod";
import { parseHotkey } from "./hotkey.js";
import { sensitiveReason } from "./screen.js";
import { assertScreenPlatform, runScreenScript, SCREEN_TIMEOUT_MS } from "./screen-run.js";
import { ToolError, type ToolDefinition, type ToolResult } from "./types.js";

/**
 * CU-3「控」（ADR-0009）：快捷键与窗口。
 *
 * 和 CU-2 分开成文件，理由跟"读"与"写"分开一样：**风险再高一档**。
 * 点一个按钮的影响是局部的（点错了再点回来）；`Ctrl+A` 之后跟一个 `Delete`
 * 就是清空整个文档，`Alt+F4` 关掉的是没保存过的东西。所以这一档：
 *
 * - 每一条都要审批；
 * - 危险组合（`Alt+F4` / `Ctrl+Shift+Esc` / `Alt+Tab`）**永不记住**；
 * - 一律拒绝的组合（`Win+…` / `Ctrl+Alt+Del`）在 `decide()` 里就拒了，连审批卡都不弹。
 *
 * ## 拖拽没做
 *
 * 拖拽只能模拟鼠标按下-移动-抬起（P/Invoke），没有语义等价物。它同时也是
 * "点错位置"最容易发生的动作（拖到一半松手）。等坐标输入那一轮一起做。
 */

interface WindowRef {
  title: string;
  proc: string;
}

const SkippedWindow = z.object({
  title: z.string(),
  proc: z.string().optional(),
  pid: z.number().optional(),
});

const ProbeOutput = z.object({
  ok: z.boolean(),
  dry: z.boolean().optional(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  sent: z.string().optional(),
  action: z.string().optional(),
  window: SkippedWindow.nullish(),
});

async function runMode(
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<z.infer<typeof ProbeOutput>> {
  const raw = await runScreenScript(env, timeoutMs, signal);
  let value: unknown;
  try {
    value = JSON.parse(raw.trim() === "" ? "{}" : raw);
  } catch {
    throw new ToolError("BAD_ARGS", "操作界面失败：子进程返回的不是 JSON");
  }
  const parsed = ProbeOutput.safeParse(value);
  if (!parsed.success) throw new ToolError("BAD_ARGS", "操作界面失败：子进程返回的结构不对");
  return parsed.data;
}

/**
 * 动手之前先探一次窗口是哪个。
 *
 * 和 CU-2 的 dry 是同一个理由：敏感判定用的是 TypeScript 侧那张表，
 * 而窗口标题只有打进 UIA 才知道。先探后做，命中密码管理器 / 银行 / 支付就一步都不做。
 */
async function probeWindow(
  mode: "hotkey" | "window",
  window: string | undefined,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WindowRef> {
  const probe = await runMode(
    {
      HIBOT_SCREEN_MODE: mode,
      HIBOT_SCREEN_TITLE: window ?? "",
      HIBOT_SCREEN_DRY: "1",
    },
    timeoutMs,
    signal,
  );
  if (!probe.ok) throw new ToolError("NOT_FOUND", "没有找到那个窗口。先用 list_windows 看看现在有哪些。");
  const win = probe.window ?? null;
  if (win === null) {
    // 没传标题、也没有前台窗口：send_hotkey 允许（发给当前焦点），window_control 不允许
    if (mode === "hotkey") return { title: "", proc: "" };
    throw new ToolError("NOT_FOUND", "没有拿到前台窗口：可能是锁屏了。用 list_windows 看看，再传窗口标题。");
  }
  const blocked = sensitiveReason({ title: win.title, process: win.proc ?? "" });
  if (blocked !== null) {
    throw new ToolError("PATH_DENIED", `「${win.title}」是${blocked}窗口，不会对它做任何操作。换一个窗口。`);
  }
  return { title: win.title, proc: win.proc ?? "" };
}

const SendHotkeyInput = z.object({
  keys: z
    .string()
    .min(1)
    .describe("快捷键，例如 Ctrl+S、Ctrl+Shift+Esc、Alt+F4。只支持 Ctrl / Alt / Shift 作修饰键"),
  window: z
    .string()
    .min(1)
    .optional()
    .describe("先把哪个窗口切到前台再发（窗口标题的一部分）。不传就发给当前焦点所在的窗口"),
});

export const sendHotkeyTool: ToolDefinition<z.infer<typeof SendHotkeyInput>> = {
  name: "send_hotkey",
  description:
    "给窗口发一个快捷键组合（Ctrl+S 保存、Ctrl+Z 撤销、Alt+F4 关闭…）。Win 键不支持。每次调用都要用户确认，危险组合每次都会问。",
  inputSchema: SendHotkeyInput,
  capabilities: ["ui.control"],
  groups: ["screen"],
  minTier: "workspace",
  timeoutMs: SCREEN_TIMEOUT_MS,
  outputBudgetChars: 2_000,
  async execute(input, ctx): Promise<ToolResult> {
    assertScreenPlatform();
    const startedAt = Date.now();
    const parsed = parseHotkey(input.keys);
    if (!parsed.ok) throw new ToolError("BAD_ARGS", parsed.reason);

    const target = await probeWindow("hotkey", input.window, this.timeoutMs, ctx.signal);
    const result = await runMode(
      {
        HIBOT_SCREEN_MODE: "hotkey",
        HIBOT_SCREEN_TITLE: input.window ?? "",
        HIBOT_SCREEN_KEYS: parsed.sendKeys,
      },
      this.timeoutMs,
      ctx.signal,
    );
    if (!result.ok) {
      /**
       * 没抢到前台就**一个键都没发**。
       *
       * SendKeys 只把键发给前台窗口，而 Windows 默认不许后台进程抢前台——不检查的后果
       * 是工具回"已发送"、用户以为按了、其实什么都没发生（真机上是网易UU远程占着前台时发现的）。
       * 这里如实报失败，并给出下一步：先 window_control 激活，或手动点一下目标窗口。
       */
      if (result.reason === "notforeground") {
        const title = result.window?.title ?? input.window ?? "";
        throw new ToolError(
          "PATH_DENIED",
          `没能把「${title}」切到前台，按键没有发送（可能被别的窗口占着前台）。可以先用 window_control 的 activate 激活它，或者手动点一下那个窗口再试。`,
        );
      }
      throw new ToolError("BAD_ARGS", `发送「${parsed.label}」时出错了：${result.detail ?? "没有更多信息"}`);
    }
    const where = target.title === "" ? "当前窗口" : `「${target.title}」`;
    const content = `已向${where}发送 ${parsed.label}${parsed.risky ? "（这个组合会改变窗口或打开系统界面，请确认结果）" : ""}。`;
    return { content, meta: { totalChars: content.length, durationMs: Date.now() - startedAt } };
  },
};

const WINDOW_ACTIONS = ["activate", "minimize", "maximize", "restore", "close"] as const;

const WindowControlInput = z.object({
  window: z.string().min(1).describe("窗口标题的一部分，不区分大小写。先用 list_windows 确认它在不在"),
  action: z
    .enum(WINDOW_ACTIONS)
    .describe("activate 切到前台、minimize 最小化、maximize 最大化、restore 还原、close 关闭"),
});

const ACTION_LABEL: Record<(typeof WINDOW_ACTIONS)[number], string> = {
  activate: "切到前台",
  minimize: "最小化",
  maximize: "最大化",
  restore: "还原",
  close: "关闭",
};

export const windowControlTool: ToolDefinition<z.infer<typeof WindowControlInput>> = {
  name: "window_control",
  description:
    "管一个窗口：切到前台、最小化、最大化、还原、关闭。关闭窗口可能丢掉没保存的内容，所以每次都会问。每次调用都要用户确认。",
  inputSchema: WindowControlInput,
  capabilities: ["ui.control"],
  groups: ["screen"],
  minTier: "workspace",
  timeoutMs: SCREEN_TIMEOUT_MS,
  outputBudgetChars: 2_000,
  async execute(input, ctx): Promise<ToolResult> {
    assertScreenPlatform();
    const startedAt = Date.now();
    const target = await probeWindow("window", input.window, this.timeoutMs, ctx.signal);
    const result = await runMode(
      {
        HIBOT_SCREEN_MODE: "window",
        HIBOT_SCREEN_TITLE: input.window,
        HIBOT_SCREEN_ACTION: input.action,
      },
      this.timeoutMs,
      ctx.signal,
    );
    if (!result.ok) {
      throw new ToolError(
        "BAD_ARGS",
        `${ACTION_LABEL[input.action]}「${target.title}」时出错了：${result.detail ?? "这个窗口不支持这个动作"}`,
      );
    }
    const content = `已${ACTION_LABEL[input.action]}「${target.title}」。`;
    return { content, meta: { totalChars: content.length, durationMs: Date.now() - startedAt } };
  },
};

export const HOTKEY_TOOLS: readonly ToolDefinition[] = [sendHotkeyTool, windowControlTool];
