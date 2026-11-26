import { z } from "zod";
import { sensitiveReason } from "./screen.js";
import { assertScreenPlatform, runScreenScript, SCREEN_TIMEOUT_MS } from "./screen-run.js";
import { ToolError, type ToolDefinition, type ToolResult } from "./types.js";

/**
 * 「点」与「填」（ADR-0009 的 CU-2）。
 *
 * 和"看"（CU-1）分开成文件的理由跟 write_file 与 read_file 分开一样：
 * 这两个工具会**改变别的应用的状态**，风险差一个量级，混在一个文件里迟早有人
 * 顺手把写的东西加到只读区旁边。
 *
 * ## 为什么只有语义操作，没有"移动鼠标点坐标"
 *
 * 这一版能做的动作全部来自 UIA 的模式：`Invoke`（按钮被按下）、`SelectionItem`（选中）、
 * `Toggle`（勾选）、`ExpandCollapse`（展开菜单）、`Value`（填输入框）。
 * 模拟真实鼠标要 `mouse_event`，那是 P/Invoke——这个项目"零原生依赖、下载即用"
 * 的承诺上不该为它开第一个洞。而且坐标点击有三个自带缺陷：
 *
 * 1. **用户核对不了**。审批卡写「要点击 **七**」，用户看得懂；写「要点击 (837,497)」，
 *    他只能盲批——那正是 ADR 里"动作预览红框"想解决的问题，而语义操作不需要它。
 * 2. **受环境影响**：窗口被遮住、DPI 缩放、多显示器负坐标，任何一项变了点下去就是别的位置。
 * 3. **自绘界面没有控件**：那种情况坐标点击才有意义，但它同时也最危险（点哪儿都可能）。
 *
 * 代价诚实说：游戏、Canvas、部分自绘工具这一版操作不了。它们会在 `read_ui_tree` 里
 * 表现为"没有任何可点控件"，然后模型拿不到可用的名字——这是能看出来的失败，
 * 不是静默点歪。
 */

const SCREEN_WINDOW = z.object({
  title: z.string(),
  proc: z.string().optional(),
  pid: z.number().optional(),
});

const SCREEN_ELEMENT = z.object({
  type: z.string(),
  name: z.string(),
});

/** 脚本 act 模式的输出。失败时 ok:false + reason，成功时带 window/element/pattern/after。 */
const ActOutput = z.object({
  ok: z.boolean(),
  dry: z.boolean().optional(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  pattern: z.string().optional(),
  action: z.string().optional(),
  after: z.string().optional(),
  count: z.number().optional(),
  types: z.array(z.string()).optional(),
  /** true = 这一次走的是旧版无障碍接口（MSAA）兜底，不是 UIA */
  msaa: z.boolean().optional(),
  name: z.string().optional(),
  window: SCREEN_WINDOW.optional(),
  element: SCREEN_ELEMENT.optional(),
});
type ActOutput = z.infer<typeof ActOutput>;

interface TargetHints {
  window?: string | undefined;
  name: string;
  type?: string | undefined;
}

async function runAct(
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ActOutput> {
  const raw = await runScreenScript(env, timeoutMs, signal);
  let value: unknown;
  try {
    value = JSON.parse(raw.trim() === "" ? "{}" : raw);
  } catch {
    throw new ToolError("BAD_ARGS", "操作界面失败：子进程返回的不是 JSON");
  }
  const parsed = ActOutput.safeParse(value);
  if (!parsed.success) throw new ToolError("BAD_ARGS", "操作界面失败：子进程返回的结构不对");
  return parsed.data;
}

/** 把脚本的 reason 翻成模型（和用户）看得懂的话。导出是为了单测——这些文案就是产品行为。 */
export function explainFailure(result: ActOutput, hints: TargetHints): ToolError {
  const win = result.window?.title ?? hints.window ?? "";
  const name = result.name ?? hints.name;
  switch (result.reason) {
    case "nowindow":
      return new ToolError(
        "NOT_FOUND",
        hints.window === undefined
          ? "没有拿到前台窗口：可能是锁屏了，或者焦点不在任何应用上。用 list_windows 看看有哪些窗口，再用 window 参数指定。"
          : `没有标题包含「${hints.window}」的窗口。先用 list_windows 看看现在有哪些。`,
      );
    case "noelement":
      return new ToolError(
        "NOT_FOUND",
        `「${win}」里没有名字正好是「${name}」的控件。名字必须和 read_ui_tree 里显示的逐字一致（包括全角空格）；先用 read_ui_tree 看一眼它到底叫什么。`,
      );
    case "ambiguous": {
      const types = (result.types ?? []).join(" / ");
      return new ToolError(
        "BAD_ARGS",
        `「${win}」里有 ${result.count ?? 0} 个控件都叫「${name}」${types === "" ? "" : `（类型：${types}）`}。加 type 参数指定是哪一类，别让我猜——猜错了就是点到别的东西上。`,
      );
    }
    case "nopattern":
      return new ToolError(
        "BAD_ARGS",
        `「${name}」这个控件不支持这个动作——它可能只是个文字块。read_ui_tree 里标了「可点」的才能点，标了「可输入」的才能填。`,
      );
    /*
     * 灰掉的控件（MSAA 的 STATE_SYSTEM_UNAVAILABLE）。
     *
     * 这条与 nopattern 必须分开说：nopattern 是「这个控件没有这种东西」，
     * 而 "灰" 是「它现在不能按，按了也不会有任何反应」——用户要做的动作完全不同
     * （等它加载完 / 先勾上前面那个框），而模型也该知道换个时机而不是换个控件。
     * 更关键的是：不判这一条就按下去，我们会报「已点击」而界面其实一动没动。
     */
    case "disabled":
      return new ToolError(
        "BAD_ARGS",
        `「${name}」现在是灰的（不可用），按下去不会有任何效果。让它先变得可用（等加载完、先勾上依赖它的选项、或者先把窗口切到正常状态），再试。`,
      );
    default:
      return new ToolError(
        "BAD_ARGS",
        `操作「${name}」时出错了：${result.detail ?? "没有更多信息"}`,
      );
  }
}

/**
 * 动手之前的"探一次"：找到窗口和控件、**先判它是不是敏感窗口**，再执行。
 *
 * 为什么非要两次调用：敏感判定用的是 TypeScript 侧那张正则表（`sensitiveReason`），
 * 而窗口标题只有打进 UIA 才知道。如果先执行再判，那一次点击已经落到密码管理器上了——
 * 判据晚一步就等于没有。多花一次约 600ms 的进程启动，换"绝不先动手再解释"。
 */
async function locateTarget(
  env: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal,
  hints: TargetHints,
): Promise<{ window: { title: string; proc: string }; element: { type: string; name: string } }> {
  const probe = await runAct({ ...env, HIBOT_SCREEN_DRY: "1" }, timeoutMs, signal);
  if (!probe.ok) throw explainFailure(probe, hints);
  const win = probe.window ?? { title: "", proc: "" };
  const blocked = sensitiveReason({ title: win.title, process: win.proc ?? "" });
  if (blocked !== null) {
    throw new ToolError(
      "PATH_DENIED",
      `「${win.title}」是${blocked}窗口，不会对它做任何操作（点击、输入都不行）。换一个窗口。`,
    );
  }
  return {
    window: { title: win.title, proc: win.proc ?? "" },
    element: probe.element ?? { type: "", name: hints.name },
  };
}

/** 成功之后说清楚"到底动了什么"——模型下一次决策要靠它。 */
export function describeSuccess(result: ActOutput): string {
  const win = result.window?.title ?? "";
  const element = result.element ?? { type: "", name: "" };
  const where = win === "" ? "" : `在「${win}」里`;
  const what = `「${element.name}」${element.type === "" ? "" : `（${element.type}）`}`;
  switch (result.pattern) {
    case "Invoke":
    // 经典界面走旧版接口兜底：效果一样（默认动作=按下），只是没有 UIA 的 Invoke 模式
    case "MsaaInvoke":
      return `已点击${where}的${what}。`;
    case "SelectionItem":
      return `已选中${where}的${what}${result.after === "True" ? "，现在处于选中状态" : ""}。`;
    case "Toggle": {
      const state = result.after === "On" ? "开" : result.after === "Off" ? "关" : "未知";
      return `已切换${where}的${what}，现在是${state}。`;
    }
    case "ExpandCollapse":
      return result.action === "collapse"
        ? `已收起${where}的${what}。`
        : `已展开${where}的${what}。`;
    case "Value":
    // 经典界面走旧版接口兜底：直接 WM_SETTEXT 写进去，读回值同样由脚本给出
    case "MsaaSetValue": {
      const shown = [...(result.after ?? "")].slice(0, 80).join("");
      return `已把${where}的${what}内容设成：「${shown}」${(result.after ?? "").length > 80 ? "…" : ""}`;
    }
    default:
      return `已对${where}的${what}执行了动作。`;
  }
}

const ACT_ACTIONS = ["invoke", "select", "toggle", "expand", "collapse"] as const;

const InvokeInput = z.object({
  window: z
    .string()
    .min(1)
    .optional()
    .describe("窗口标题的一部分，不区分大小写。不传就是前台窗口；先用 list_windows 确认它在不在"),
  name: z
    .string()
    .min(1)
    .describe("控件的名字，要和 read_ui_tree 显示的逐字一致（例如「七」「保存」「关闭标签页」）"),
  type: z
    .string()
    .min(1)
    .optional()
    .describe("控件类型（Button / MenuItem / TabItem / RadioButton …）。同名控件不止一个时用它指定"),
  action: z
    .enum(ACT_ACTIONS)
    .optional()
    .describe("默认按控件能力自动挑（按钮点、列表项选、勾选框切换）；只有自动挑错时才需要指定"),
});

export const invokeUiElementTool: ToolDefinition<z.infer<typeof InvokeInput>> = {
  name: "invoke_ui_element",
  description:
    "点一个界面上的控件：按按钮、选列表项、勾选框、展开菜单。名字必须和 read_ui_tree 显示的逐字一致，所以一般先 read_ui_tree 看一眼。每次调用都要用户确认。",
  inputSchema: InvokeInput,
  capabilities: ["ui.control"],
  groups: ["screen"],
  minTier: "workspace",
  timeoutMs: SCREEN_TIMEOUT_MS,
  outputBudgetChars: 2_000,
  async execute(input, ctx): Promise<ToolResult> {
    assertScreenPlatform();
    const startedAt = Date.now();
    const env: Record<string, string> = {
      HIBOT_SCREEN_MODE: "act",
      HIBOT_SCREEN_TITLE: input.window ?? "",
      HIBOT_SCREEN_NAME: input.name,
      HIBOT_SCREEN_TYPE: input.type ?? "",
      HIBOT_SCREEN_ACTION: input.action === undefined ? "auto" : input.action,
    };
    const hints: TargetHints = { window: input.window, name: input.name, type: input.type };
    await locateTarget(env, this.timeoutMs, ctx.signal, hints);
    const result = await runAct(env, this.timeoutMs, ctx.signal);
    if (!result.ok) throw explainFailure(result, hints);
    const content = describeSuccess(result);
    return { content, meta: { totalChars: content.length, durationMs: Date.now() - startedAt } };
  },
};

const SetValueInput = z.object({
  window: z.string().min(1).optional().describe("窗口标题的一部分；不传就是前台窗口"),
  name: z
    .string()
    .min(1)
    .describe("输入框的名字，要和 read_ui_tree 显示的逐字一致（记事本的编辑区叫「文本编辑器」）"),
  type: z.string().min(1).optional().describe("控件类型，同名控件不止一个时用它指定"),
  value: z.string().max(10_000).describe("要填进去的内容。会整段替换原有内容，不是追加"),
});

export const setUiValueTool: ToolDefinition<z.infer<typeof SetValueInput>> = {
  name: "set_ui_value",
  description:
    "把一个输入框的内容整段设成指定文本（不是追加）。比模拟键盘可靠：一次写完、支持中文、不受输入法影响。只能用于 read_ui_tree 里标了「可输入」的控件。每次调用都要用户确认。",
  inputSchema: SetValueInput,
  capabilities: ["ui.control"],
  groups: ["screen"],
  minTier: "workspace",
  timeoutMs: SCREEN_TIMEOUT_MS,
  outputBudgetChars: 2_000,
  async execute(input, ctx): Promise<ToolResult> {
    assertScreenPlatform();
    const startedAt = Date.now();
    const env: Record<string, string> = {
      HIBOT_SCREEN_MODE: "act",
      HIBOT_SCREEN_TITLE: input.window ?? "",
      HIBOT_SCREEN_NAME: input.name,
      HIBOT_SCREEN_TYPE: input.type ?? "",
      HIBOT_SCREEN_ACTION: "setvalue",
      HIBOT_SCREEN_TEXT: input.value,
    };
    const hints: TargetHints = { window: input.window, name: input.name, type: input.type };
    await locateTarget(env, this.timeoutMs, ctx.signal, hints);
    const result = await runAct(env, this.timeoutMs, ctx.signal);
    if (!result.ok) throw explainFailure(result, hints);
    const content = describeSuccess(result);
    return { content, meta: { totalChars: content.length, durationMs: Date.now() - startedAt } };
  },
};

export const CONTROL_TOOLS: readonly ToolDefinition[] = [invokeUiElementTool, setUiValueTool];
