import { execFile } from "node:child_process";
import { z } from "zod";
import {
  looksSparseTree,
  parseScreenCapture,
  parseWindowList,
  renderScreenTree,
  renderWindowList,
  ScreenParseError,
  sensitiveReason,
  type ScreenCapture,
} from "./screen.js";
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
 * 一次读屏幕要跑的 PowerShell 脚本。
 *
 * **两条硬约束，改这个字符串时别违反**：
 *
 * 1. **不许出现双引号**。它经 `-Command` 传进 powershell.exe，命令行转义会把引号吃掉
 *    （实测：C# 内联代码的 `[DllImport("user32.dll")]` 变成 `[DllImport('user32.dll')]`，
 *    Add-Type 报「字符文本中的字符太多」）。所以"前台窗口"不走 P/Invoke 的
 *    `GetForegroundWindow`，而是拿 UIA 的 `FocusedElement` 一路向父级回溯到
 *    桌面的直接子元素——语义一样（有焦点的那个应用），代价是零原生调用。
 *
 *    也不用 `.ps1` 文件：脚本得随包发到用户机器上，asar 里放 ps1 要额外配
 *    asarUnpack，内联的脚本内容就是 JS 字面量，跟着 bundle 走。
 *
 * 2. **面向模型的文案一律不写在这里**。脚本只吐数据：哪类窗口不能看、节点少到
 *    多少算异常要重读，那些判断都在 `screen.ts` 里——那里能直接在 node 里单测，
 *    而一段 PowerShell 要起 Windows、开应用才跑得起来。
 */
const SCREEN_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName UIAutomationClient",
  "Add-Type -AssemblyName UIAutomationTypes",
  "$AE=[System.Windows.Automation.AutomationElement]",
  "$TS=[System.Windows.Automation.TreeScope]",
  "$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker",
  "$truecond=[System.Windows.Automation.Condition]::TrueCondition",
  "if ($env:HIBOT_SCREEN_MODE -eq 'list') {",
  "  $rows=@()",
  "  foreach ($k in $AE::RootElement.FindAll($TS::Children,$truecond)) {",
  "    try { $c=$k.Current } catch { continue }",
  "    if ([string]::IsNullOrEmpty($c.Name)) { continue }",
  "    $r=$c.BoundingRectangle",
  "    if ($r.Width -lt 80 -or $r.Height -lt 60) { continue }",
  "    $pn=''",
  "    try { $pn=(Get-Process -Id $c.ProcessId -ErrorAction Stop).ProcessName } catch { $pn='' }",
  "    $rows+=[PSCustomObject]@{name=$c.Name;proc=$pn;pid=$c.ProcessId;x=[int]$r.X;y=[int]$r.Y;w=[int]$r.Width;h=[int]$r.Height}",
  "  }",
  "  ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress",
  "  exit 0",
  "}",
  "$needle=$env:HIBOT_SCREEN_TITLE",
  "$max=[int]$env:HIBOT_SCREEN_MAX",
  "$depthLimit=[int]$env:HIBOT_SCREEN_DEPTH",
  "$target=$null",
  "if (-not [string]::IsNullOrEmpty($needle)) {",
  "  $low=$needle.ToLower()",
  "  foreach ($k in $AE::RootElement.FindAll($TS::Children,$truecond)) {",
  "    try { if ($k.Current.Name.ToLower().Contains($low)) { $target=$k; break } } catch { continue }",
  "  }",
  "} else {",
  "  try { $cur=$AE::FocusedElement } catch { $cur=$null }",
  "  while ($null -ne $cur) {",
  "    $parent=$null",
  "    try { $parent=$walker.GetParent($cur) } catch { $parent=$null }",
  "    if ($null -eq $parent) { break }",
  "    try { if ($parent.Current.ControlType.ProgrammaticName -eq 'ControlType.Desktop') { break } } catch { break }",
  "    $cur=$parent",
  "  }",
  "  $target=$cur",
  "}",
  "if ($null -eq $target) { ConvertTo-Json -InputObject ([PSCustomObject]@{title='';nodes=@()}) -Depth 3 -Compress; exit 0 }",
  "$script:n=0",
  "$script:rows=@()",
  "function Walk($e,$d) {",
  "  try {",
  "    if ($script:n -ge $max) { return }",
  "    if ($d -gt $depthLimit) { return }",
  "    $script:n++",
  "    $c=$e.Current",
  "    $r=$c.BoundingRectangle",
  "    $val=''",
  "    $ed=$false",
  "    $p=$null",
  "    if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p)) {",
  "      try { $val=$p.Current.Value; $ed=(-not $p.Current.IsReadOnly) } catch { $val=''; $ed=$false }",
  "    }",
  "    $k=$false",
  "    if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)) { $k=$true }",
  "    else { if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)) { $k=$true } }",
  "    $script:rows+=[PSCustomObject]@{t=$c.ControlType.ProgrammaticName.Replace('ControlType.','');n=$c.Name;v=$val;x=[int]$r.X;y=[int]$r.Y;w=[int]$r.Width;h=[int]$r.Height;d=$d;k=$k;e=$ed;o=$c.IsOffscreen;dis=(-not $c.IsEnabled)}",
  "    $ch=$walker.GetFirstChild($e)",
  "    while ($null -ne $ch) { Walk $ch ($d+1); $ch=$walker.GetNextSibling($ch) }",
  "  } catch { return }",
  "}",
  "Walk $target 0",
  "$pn=''",
  "try { $pn=(Get-Process -Id $target.Current.ProcessId -ErrorAction Stop).ProcessName } catch { $pn='' }",
  "ConvertTo-Json -InputObject ([PSCustomObject]@{title=$target.Current.Name;proc=$pn;nodes=@($script:rows)}) -Depth 4 -Compress",
].join("\n");

const SCREEN_TIMEOUT_MS = 10_000;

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

function assertWindows(): void {
  if (process.platform === "win32") return;
  throw new ToolError(
    "BAD_ARGS",
    `读屏幕现在只支持 Windows（这里是 ${process.platform}）。macOS 要"辅助功能"授权、Linux Wayland 根本禁止模拟输入，这两条都还没做——不假装能用。`,
  );
}

function runScreenScript(env: Record<string, string>, timeoutMs: number, signal: AbortSignal): Promise<string> {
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
          reject(new ToolError("CANCELED", "读屏幕被取消了"));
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
  return new ToolError("BAD_ARGS", `读屏幕失败了：${detail ?? error.message}`);
}

async function captureWindow(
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
    assertWindows();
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
    assertWindows();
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
    const clipped = capture.nodes.length >= maxNodes;
    const body = renderScreenTree(capture.nodes);
    const t = truncateOutput(
      clipped
        ? `${header}\n${body}\n\n（已到 maxNodes=${maxNodes} 上限，后面可能还有控件没列出来：调大 maxNodes，或者指定更小的 depth 只看外层）`
        : `${header}\n${body}`,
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
