import { z } from "zod";
import {
  legacyTreeNote,
  looksSparseTree,
  parseWindowList,
  renderScreenTree,
  renderWindowList,
  sensitiveReason,
} from "./screen.js";
import { assertScreenPlatform, captureWindow, runScreenScript, SCREEN_TIMEOUT_MS } from "./screen-run.js";
import { truncateOutput } from "./truncate.js";
import { ToolError, type ToolDefinition, type ToolResult } from "./types.js";

/**
 * 「看」屏幕（ADR-0009 的 CU-1）。
 *
 * 只读，不点也不打字：这一步给模型的是**界面上有什么**，不是**能对它做什么**。
 * 代价为零的话它就该一直开着——只读没有副作用，多一层审批只会逼用户
 * 对"看一眼"这件事连续点头，然后对所有审批都习惯性点允许。
 *
 * 为什么是 PowerShell 而不是原生模块：UIA 是 .NET Framework 自带的
 * （`UIAutomationClient` / `UIAutomationTypes`），Windows PowerShell 5.1 直接能用。
 * `nut-js` / `node-window-manager` 那些原生模块要 asarUnpack、要 rebuild，
 * 是这个项目"零原生依赖、下载即用"最重要的那条承诺上唯一的窟窿——能不用就不用。
 */

/**
 * Chromium 系窗口的 AX 树要等一次才铺开。
 *
 * 实测 HiBot 自己的窗口：首读 **14** 个节点（只有窗口边框），等 400ms 再读 **376** 个
 * （整棵 DOM 树）。原因是 Chromium 只在检测到无障碍客户端之后才把渲染器那棵树接进
 * UIA——第一次读恰好发生在它接上之前。
 *
 * 所以这里是"读完发现偏少 → 等一次 → 重读 → 取多的那份"。判据（多少算少）在
 * screen.ts 里，脚本不知道什么叫"少"。
 */
const WARMUP_DELAY_MS = 400;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const EmptyInput = z.object({});

export const listWindowsTool: ToolDefinition<z.infer<typeof EmptyInput>> = {
  name: "list_windows",
  description:
    "看当前屏幕上开着哪些窗口（标题、进程、位置）。用户说「看看我屏幕上」、要操作某个应用但不知道它在不在、或者要读界面却不知道窗口叫什么时，先用它。密码管理器、银行、支付这类窗口不会出现在结果里。",
  inputSchema: EmptyInput,
  capabilities: ["ui.inspect"],
  groups: ["screen"],
  minTier: "readonly",
  timeoutMs: SCREEN_TIMEOUT_MS,
  outputBudgetChars: 8_000,
  async execute(_input, ctx): Promise<ToolResult> {
    assertScreenPlatform();
    let raw: string;
    try {
      raw = await runScreenScript({ HIBOT_SCREEN_MODE: "list" }, this.timeoutMs, ctx.signal);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError("BAD_ARGS", error instanceof Error ? error.message : String(error));
    }
    let all;
    try {
      all = parseWindowList(raw);
    } catch (error) {
      throw new ToolError("BAD_ARGS", error instanceof Error ? error.message : String(error));
    }
    const visible = all.filter((win) => sensitiveReason(win) === null);
    const hidden = all.length - visible.length;
    const body = renderWindowList(visible);
    const t = truncateOutput(
      hidden === 0 ? body : `${body}\n\n（另有 ${hidden} 个窗口属于密码管理器/银行/支付这类应用，已屏蔽）`,
      this.outputBudgetChars,
    );
    return {
      content: t.content,
      truncated: t.truncated,
      meta: { totalChars: t.totalChars },
    };
  },
};

const ReadUiTreeInput = z.object({
  window: z
    .string()
    .min(1)
    .optional()
    .describe("窗口标题的一部分，不区分大小写。不传就读当前前台窗口"),
  depth: z.number().int().min(1).max(15).optional().describe("控件树最多看几层，默认 6"),
  maxNodes: z
    .number()
    .int()
    .min(10)
    .max(1000)
    .optional()
    .describe("最多返回多少个控件，默认 200"),
});

export const readUiTreeTool: ToolDefinition<z.infer<typeof ReadUiTreeInput>> = {
  name: "read_ui_tree",
  description:
    "读一个窗口里有哪些控件：按钮、输入框、列表项、页签的名字和位置，每行都带中心点坐标。用户要你操作某个界面（「在记事本里打一行字」「点那个按钮」）、或者你需要知道界面上有什么时用它。不传 window 读的是**前台窗口**（通常就是 HiBot 自己，或者用户刚点的那个应用）；要读别的应用，先用 list_windows 挑一个再传窗口标题进去。",
  inputSchema: ReadUiTreeInput,
  capabilities: ["ui.inspect"],
  groups: ["screen"],
  minTier: "readonly",
  timeoutMs: SCREEN_TIMEOUT_MS,
  outputBudgetChars: 24_000,
  async execute(input, ctx): Promise<ToolResult> {
    assertScreenPlatform();
    const depth = input.depth ?? 6;
    const maxNodes = input.maxNodes ?? 200;
    const env: Record<string, string> = {
      HIBOT_SCREEN_MODE: "read",
      HIBOT_SCREEN_TITLE: input.window ?? "",
      HIBOT_SCREEN_DEPTH: String(depth),
      HIBOT_SCREEN_MAX: String(maxNodes),
    };

    let capture = await captureWindow(env, this.timeoutMs, ctx.signal);
    if (capture.title === "") {
      throw new ToolError(
        "NOT_FOUND",
        input.window === undefined
          ? "没有拿到前台窗口：可能是锁屏了，或者焦点不在任何应用上。用 list_windows 看看有哪些窗口，再用 window 参数指定。"
          : `没有标题包含「${input.window}」的窗口。先用 list_windows 看看现在有哪些。`,
      );
    }

    // 偏少就等一下再读一次：Chromium 系的 AX 树要等它把渲染器接进 UIA（见 WARMUP_DELAY_MS）
    if (looksSparseTree(capture.nodes)) {
      await delay(WARMUP_DELAY_MS);
      const again = await captureWindow(env, this.timeoutMs, ctx.signal);
      if (again.nodes.length > capture.nodes.length) capture = again;
    }

    /**
     * 敏感窗口在这里才拦：判据是标题与进程名，而这两样在 UIA 里本来就公开。
     * 关键是**一个节点都不回给模型**——读进本进程不算泄露，送进上下文才算。
     */
    const blocked = sensitiveReason(capture);
    if (blocked !== null) {
      throw new ToolError(
        "PATH_DENIED",
        `「${capture.title.trim() === "" ? "这个窗口" : capture.title}」是${blocked}窗口，不读取它的内容。换一个窗口。`,
      );
    }

    const header = `窗口「${capture.title}」${capture.process === "" ? "" : ` · ${capture.process}`} · ${capture.nodes.length} 个控件（深度 ≤ ${depth}）`;
    const legacyNote = legacyTreeNote(capture.msaa);
    const clipped = capture.nodes.length >= maxNodes;
    const body = renderScreenTree(capture.nodes);
    const t = truncateOutput(
      clipped
        ? `${header}\n${body}\n\n（已到 maxNodes=${maxNodes} 上限，后面可能还有控件没列出来：调大 maxNodes，或者指定更小的 depth 只看外层）`
        : legacyNote === ""
          ? `${header}\n${body}`
          : `${header}\n${legacyNote}\n${body}`,
      this.outputBudgetChars,
    );
    return {
      content: t.content,
      truncated: t.truncated || clipped,
      meta: { totalChars: t.totalChars },
    };
  },
};

export const SCREEN_TOOLS: readonly ToolDefinition[] = [listWindowsTool, readUiTreeTool];
