import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 「用户看不见的窗口」夹具：给 CU（计算机操作）用例当一个靶子。
 *
 * e2e/cu-forms.spec.ts 那套靶子是记事本——它必须真的出现在屏幕上，还要靠前台的键鼠输入。
 * 这一份不一样，它要证明的是相反的那件事：
 *
 *   用 AI 干活时你的窗口不乱跳。点/填只用 UIA 的语义模式（Invoke / Value），从不
 *   AppActivate / SetForegroundWindow，所以后台窗口也能被操作，而且不抢前台。
 *
 * 要证明这件事，靶子必须满足三个条件，缺一条用例就变成自欺欺人：
 *
 * 1. 用户全程看不到它：产品承诺的「不乱跳」是给用户看的，靶子自己就不能先跳出来。
 *    所以窗口开在 (-4000, -4000)——任何一台正常机器（哪怕是最长的多显示器横排）都不会有
 *    像素落在那里；ShowInTaskbar=false 让任务栏不出现它的按钮；ShowActivated=false 让
 *    Show() 不激活它（WPF 的 Show 默认会抢一次前台，这一条是必须的）。
 * 2. UIA 真的看得见它：操作走的是 UIA 的控件树（packages/tools/src/screen-script.ts 的
 *    act 模式：按标题找顶层窗口，按 Name 逐字匹配控件，再套模式），所以窗口必须是真实的
 *    顶层窗口。屏幕外不影响这件事——UIA 遍历的是窗口树，不是屏幕像素。夹具自己会等
 *    AutomationElement.RootElement 里真出现这个标题才返回：「以为起来了」和「UIA 看得见」
 *    是两件事，这里只认后者。
 * 3. 控件的 UIA Name 稳定：产品的 FindWindow 按标题包含匹配，CollectByName 按 Name 逐字
 *    匹配。控件不给显式名字时，UIA 的 Name 默认取自内容——输入框一被写进东西，名字就跟着
 *    变，第二次匹配就到不了它。所以两个控件都显式设名字（quiet-input / quiet-button）。
 *
 * ## 为什么宿主是 WPF 而不是 WinForms（本文件最反直觉的一处，有实测）
 *
 * 任务书上写的是 PowerShell + System.Windows.Forms。实测在这台机器（Windows PowerShell
 * 5.1、.NET Framework 4.8；-STA 与默认 MTA 都试过）上，WinForms 的两个控件在 UIA 里是这样：
 *
 *     Window | name=[hibot-quiet-xxxxxx] | class=[WindowsForms10.Window.8.app...] | pats=Window,Transform
 *       Pane | name=[]                  | class=[WindowsForms10.EDIT.app...]   | pats=
 *       Pane | name=[ok]                | class=[WindowsForms10.BUTTON.app...] | pats=
 *
 * 也就是说：控件的 ControlType 是 Pane、名字取自窗口文本（显式设的 AccessibleName 被无视）、
 * 一个模式都没有（既没有 Value 也没有 Invoke）。产品那套 CollectByName 加
 * TryGetCurrentPattern 在这种控件上必然落到 noelement / nopattern——不是「没点到」，是
 * 「根本够不着」。窗口位置跟这件事无关：把它摆到 (100, 100) 并把 Opacity 设成 0，出来的还是
 * 这三个 Pane。所以问题在 WinForms 的 UIA 暴露方式，不在「开在屏幕外」。
 *
 * 换成同一份 PowerShell 进程里的 WPF，同一个位置、同一个标题，UIA 立刻给的是正常东西：
 *
 *     Window | name=[hibot-quiet-xxxxxx]
 *       Edit   | name=[quiet-input]  | pats=Value,Scroll,Text,SynchronizedInput
 *       Button | name=[quiet-button] | pats=Invoke,SynchronizedInput
 *
 * 于是交付的夹具用 WPF 承载两个控件，窗口属性按任务书那份清单逐条对上（见 buildScript 里
 * 的注释）。这也顺带说明一条对产品有用的事实：UIA 面前没有「屏幕外窗口」这一说，只有
 * 「窗口树的节点」。
 *
 * ## 实测出来的另一个坑：UIA 会把靶子抬到前台
 *
 * 在这台机器上，每一次跨进程的 UIA 动作都会把这个 WPF 窗口抬成前台窗口一次（裸 UIA 探针、
 * 完全不经产品也一样）。这不是产品干的，但夹具不能不管：窗口虽然看不见，它当前台的那一瞬间
 * 用户正在敲的键就会落进来——实测真的抓到过一次，输入框里多出了用户当时正在打的那几个字。
 * 所以夹具做了两件事：两个控件设成不接受键盘焦点（键没有落点，也不会误按到按钮），以及每次
 * 被激活后 350ms 把前台还给"被抬起之前那个窗口"（不是启动时那个，用户中途换窗口不会被拽回来）。
 *
 * 这一段也把"产品自己抢前台"抹平了，所以「act 里不许出现 AppActivate」这条性质由
 * cu-quiet.spec.ts 里的静态护栏配合守着（见那个文件头）。
 *
 * ## 脚本必须是纯 ASCII 的 .ps1，且用 -File 跑
 *
 * Windows PowerShell 5.1 按 ANSI 读 .ps1：文件里只要有一个字节不是 ASCII 且不是本机代码页，
 * 整段就会变成乱码，报的是一堆「字符串缺少终止符」的假错误（实测：中文那一行变成
 * 闈欓粯鍐欒繘鍘荤殑涓€琛? 这样的东西，然后解析失败）。这段脚本里因此一个中文都没有——中文
 * 只出现在用例写进去的值里，那条路走的是环境变量与 -Command（UTF-16 命令行），不受影响。
 *
 * ## 收尾必须杀掉整棵树
 *
 * 夹具是一个 powershell.exe，它下面可能还有 conhost / csc（Add-Type 的编译器）。只
 * Stop-Process 主进程不够干净，会留下跑到用例结束之后的残余进程。taskkill /T 连子进程一起收，
 * 临时目录也一并删掉——跑完不留 powershell、不留临时文件。
 */

/** 窗口标题前缀。产品按标题包含匹配，所以只有后缀需要唯一。 */
const TITLE_PREFIX = "hibot-quiet-";

/** 从开始到「UIA 看得见」最多等多久。冷启动要加载 PresentationFramework，实测 1~3 秒。 */
const READY_TIMEOUT_MS = 20_000;

/** 探测窗口的轮询间隔。 */
const POLL_MS = 250;

export interface QuietRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QuietWindow {
  /** 唯一的窗口标题，用例把它当 window 参数传给产品 */
  title: string;
  /** 顶层窗口的 UIA 句柄（证据用） */
  hwnd: number;
  /** UIA 报的窗口矩形；用例拿它核对「确实在屏幕外」 */
  rect: QuietRect;
  /** 夹具启动**之前**的前台窗口句柄：宿主环境里可能有人（远程控制类软件）自己来回抢，留作对照 */
  foregroundBefore: string;
  /**
   * 控件的 Text 被镜像到这个文件（每 300ms 一次）。
   *
   * 只有 WinForms 靶子会写它：那种靶子用无障碍接口读回来等于拿被测的东西自证，
   * 所以让控件把自己的状态写到文件里，用例读文件。WPF 靶子这一格永远是空文件。
   */
  mirrorPath: string;
  /** 杀掉整个进程树并删掉临时目录。重复调用无副作用。 */
  stop(): Promise<void>;
}

interface ShellResult {
  ok: boolean;
  out: string;
  /** PowerShell 自己的报错。读失败和「窗口不在」是两件事，别混成一句 */
  err: string;
}

/** 跑一段 -Command：给探测用，内容里不出现中文，也不出现双引号（命令行转义会吃引号）。 */
function powershell(command: string): Promise<ShellResult> {
  return new Promise((done) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { windowsHide: true, timeout: 30_000, encoding: "utf8" },
      (error, stdout, stderr) => {
        const err = stderr
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line !== "" && !line.startsWith("+") && !line.startsWith("At line"));
        done({ ok: error === null, out: (stdout ?? "").trim(), err: err ?? "" });
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * 三段探测共用的开头。
 *
 * UIAutomationTypes 必须跟着 UIAutomationClient 一起 load：TreeScope / Condition 定义在
 * 前者里，只 load 后者时类型解析是看运气的（cu-real / cu-forms 的注释里记着这个坑）。
 * 找窗口一律从 RootElement 的 Children 开始按标题包含匹配——和产品 screen-script.ts 的
 * FindWindow 同一条路径，否则「产品能不能看见」这件事就没被验到。
 */
function uiaHead(): string {
  return [
    // 必须置顶：PowerShell 5.1 往管道写 stdout 时按 OutputEncoding 编码，默认是 OEM 936，
    // Node 按 UTF-8 解出来的就是那种 Ĭдȥ 的乱码——值本身没错，是读法错了。
    // 产品那段 screen-script.ts 第一行也是这么干的，所以它读中文一直是准的。
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName UIAutomationClient",
    "Add-Type -AssemblyName UIAutomationTypes",
    "$AE=[System.Windows.Automation.AutomationElement]",
    "$TS=[System.Windows.Automation.TreeScope]",
    "$TC=[System.Windows.Automation.Condition]::TrueCondition",
    "$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker",
    // 结尾这个分号不能省：后面拼上来的是 $w=$null 这样的语句，少了它就是 ControlViewWalker$w
  ].join("; ") + "; ";
}

/** 按标题包含找顶层窗口（找不到就吐 MISS）。标题是我们自己生成的纯 ASCII，直接单引号拼进去。 */
function findWindowExpr(title: string): string {
  return (
    "$w=$null; " +
    "foreach ($k in $AE::RootElement.FindAll($TS::Children,$TC)) { try { " +
    "if ($k.Current.Name -and $k.Current.Name.ToLower().Contains('" + title.toLowerCase() + "')) { $w=$k; break } } catch {} }; " +
    "if ($null -eq $w) { 'MISS'; exit 1 }; "
  );
}

/** 在窗口子树里按 Name 逐字找控件（产品 CollectByName 的同一套判定）。 */
function findChildFn(): string {
  return (
    "function FindChild($root,$name) { $stack=New-Object System.Collections.Stack; $stack.Push($root); " +
    "while ($stack.Count -gt 0) { $e=$stack.Pop(); try { if ($e.Current.Name -eq $name) { return $e } } catch {}; " +
    "$ch=$null; try { $ch=$walker.GetFirstChild($e) } catch { continue }; " +
    "while ($null -ne $ch) { $stack.Push($ch); try { $ch=$walker.GetNextSibling($ch) } catch { break } } } " +
    "return $null }; "
  );
}

/**
 * 夹具脚本（纯 ASCII，原因见文件头）。
 *
 * 窗口属性逐条对上任务书那份清单：
 * - StartPosition=Manual + Location=(-4000,-4000) → WindowStartupLocation=Manual + Left/Top
 * - FormBorderStyle=FixedSingle → WindowStyle=SingleBorderWindow + ResizeMode=NoResize
 * - ShowInTaskbar=false / TopMost=false / 尺寸 480x320 → 同名属性
 * - 另外加 ShowActivated=false：WPF 的 Show() 默认会激活窗口，不设它夹具一启动就抢前台
 *
 * 控件的名字必须显式设（AutomationProperties.SetName）：WPF 的 Name 默认同样取自内容，
 * 输入框被写进东西之后名字就变了。SetAutomationId 一起设只是为了调试时好认。
 *
 * 按钮的 Click 把输入框的值改成 clicked-by-invoke：这是「Invoke 真的执行了」的唯一证据——
 * 工具卡上的「完成」只说明模式调用没抛异常。
 */
function buildScript(title: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName PresentationFramework",
    "Add-Type -AssemblyName PresentationCore",
    "Add-Type -AssemblyName WindowsBase",
    // 前台句柄读写：用来把 UIA 把窗口抬到前台这件事还回去（原因见下面 Add_Activated 的注释）
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; " +
      "public static class Fore { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); " +
      "[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); }'",
    "$win = New-Object System.Windows.Window",
    "$win.Title = '" + title + "'",
    "$win.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual",
    "$win.WindowStyle = [System.Windows.WindowStyle]::SingleBorderWindow",
    "$win.Left = -4000",
    "$win.Top = -4000",
    "$win.Width = 480",
    "$win.Height = 320",
    "$win.ShowInTaskbar = $false",
    "$win.ShowActivated = $false",
    "$win.Topmost = $false",
    "$win.ResizeMode = [System.Windows.ResizeMode]::NoResize",
    "$panel = New-Object System.Windows.Controls.StackPanel",
    "$script:tb = New-Object System.Windows.Controls.TextBox",
    "[void][System.Windows.Automation.AutomationProperties]::SetAutomationId($script:tb, 'quiet-input')",
    "[void][System.Windows.Automation.AutomationProperties]::SetName($script:tb, 'quiet-input')",
    "$script:tb.Margin = New-Object System.Windows.Thickness(16, 16, 16, 8)",
    "$script:btn = New-Object System.Windows.Controls.Button",
    "[void][System.Windows.Automation.AutomationProperties]::SetAutomationId($script:btn, 'quiet-button')",
    "[void][System.Windows.Automation.AutomationProperties]::SetName($script:btn, 'quiet-button')",
    "$script:btn.Content = 'ok'",
    "$script:btn.Width = 120",
    "$script:btn.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left",
    "$script:btn.Margin = New-Object System.Windows.Thickness(16, 0, 16, 16)",
    "$script:btn.Add_Click({ $script:tb.Text = 'clicked-by-invoke' })",
    // 两个控件都不接受键盘焦点：UIA 把窗口抬到前台那几百毫秒里，用户正在敲的键没有落点，
    // 既不会落进输入框（把断言搅乱），也不会被空格/回车按下按钮。模式调用不看焦点，照样能用。
    "$script:tb.Focusable = $false",
    "$script:btn.Focusable = $false",
    "[void]$panel.Children.Add($script:tb)",
    "[void]$panel.Children.Add($script:btn)",
    "$win.Content = $panel",
    // 每一次被激活都把前台还回去。实测（裸 UIA 探针、不经过产品）WPF 这一侧的 provider 在每次
    // 跨进程动作时都会把这个窗口抬到前台；用户看不见它，但它是前台窗口时用户敲的键就落进来了
    // （实测抓到过一次：控件里多出了用户正敲的那几个字）。所以每次激活都还回去，还的目标是
    // "被抬起之前那个前台窗口"——不是启动时的那个，用户中途换窗口也不会被拽回去。
    // Activated 触发时 GetForegroundWindow() 还是"被抬起来之前"那个窗口（实测），正好拿来当还的目标。
    // 一次不一定够：这一次激活有时会在我们调用 SetForegroundWindow 之后才真正落定，所以连打三下。
    "$script:self = [System.IntPtr]::Zero",
    "$script:backTo = [System.IntPtr]::Zero",
    "$script:restoreTimer = $null",
    "$script:restoreTicks = 0",
    "$win.Add_Activated({",
    "  $prev = [Fore]::GetForegroundWindow()",
    "  if ($prev -ne $script:self) { $script:backTo = $prev }",
    "  $script:restoreTicks = 0",
    "  if ($null -eq $script:restoreTimer) {",
    "    $script:restoreTimer = New-Object System.Windows.Threading.DispatcherTimer",
    "    $script:restoreTimer.Interval = [TimeSpan]::FromMilliseconds(200)",
    "    $script:restoreTimer.Add_Tick({",
    "      if ($script:backTo -ne [System.IntPtr]::Zero) { [void][Fore]::SetForegroundWindow($script:backTo) }",
    "      $script:restoreTicks = $script:restoreTicks + 1",
    "      if ($script:restoreTicks -ge 3) { $script:restoreTimer.Stop(); $script:restoreTimer = $null }",
    "    })",
    "  }",
    "  $script:restoreTimer.Stop()",
    "  $script:restoreTimer.Start()",
    "})",
    "$win.Show()",
    "$script:self = [System.Windows.Interop.WindowInteropHelper]::new($win).Handle",
    // Window.Handle 是 WindowInteropHelper 上的属性，不是 Window 自己的（写成 $win.Handle 会拿到 null）
    "[Console]::Out.WriteLine('shown left=' + $win.Left + ' top=' + $win.Top + ' hwnd=' + [System.Windows.Interop.WindowInteropHelper]::new($win).Handle.ToInt64())",
    "[Console]::Out.Flush()",
    "[System.Windows.Threading.Dispatcher]::Run()",
  ].join("\r\n");
}

/**
 * 同一个靶子的另一种外壳：**WinForms**（2026-11-26 加）。
 *
 * 为什么需要它：WinForms / MFC / 经典 Win32 界面在这台机器的 UIA 里只剩 `Pane` + 零模式
 * （既没有 `Value` 也没有 `Invoke`，`AccessibleName` 被无视），而产品的 act 模式现在会在
 * 「UIA 里这个名字干不了这个动作」时退到旧版无障碍接口（MSAA）。这个靶子就是那条退路的
 * 唯一回归：UIA 走不通，MSAA 必须走得通。
 *
 * 两处与 WPF 靶子不同的做法，都是被迫的：
 * 1. **`Show()` 会激活窗口**（WinForms 没有 WPF 的 `ShowActivated`）。所以在 Show 之前记下
 *    当前前台，Show 之后 150ms 还回去——用户屏幕上不会闪，也不会被夺走焦点。
 * 2. **读回不靠无障碍接口**：这个靶子的控件在 UIA 里读不到值，而用 MSAA 读回来等于用同一套
 *    接口自证。所以控件的 `Text` 每 300ms 镜像进一个文件，用例读文件——那是控件自己的状态，
 *    与产品走哪条接口无关。
 */
function buildWinFormsScript(title: string, mirrorFile: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; " +
      "public static class Fore { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); " +
      "[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); }'",
    "$f = New-Object System.Windows.Forms.Form",
    "$f.Text = '" + title + "'",
    "$f.StartPosition = 'Manual'",
    "$f.Location = New-Object System.Drawing.Point(-4000,-4000)",
    "$f.Size = New-Object System.Drawing.Size(480,320)",
    "$f.ShowInTaskbar = $false",
    "$f.FormBorderStyle = 'FixedSingle'",
    "$script:tb = New-Object System.Windows.Forms.TextBox",
    "$script:tb.AccessibleName = 'quiet-input'",
    "$script:tb.Location = New-Object System.Drawing.Point(20,70)",
    "$script:tb.Size = New-Object System.Drawing.Size(320,24)",
    "$script:btn = New-Object System.Windows.Forms.Button",
    "$script:btn.AccessibleName = 'quiet-button'",
    "$script:btn.Text = 'ok'",
    "$script:btn.Location = New-Object System.Drawing.Point(20,20)",
    "$script:btn.Size = New-Object System.Drawing.Size(160,30)",
    "$script:btn.Add_Click({ $script:tb.Text = 'clicked-by-invoke' })",
    // 灰掉的第三个控件：专门守"灰的按钮按了不会有任何效果，产品必须如实说，而不是报已点击"。
    // 它的 Click 一旦跑了就把镜像改成 must-not-happen——用例据此证明"什么也没发生"。
    "$script:grey = New-Object System.Windows.Forms.Button",
    "$script:grey.AccessibleName = 'quiet-disabled'",
    "$script:grey.Text = 'disabled-ok'",
    "$script:grey.Enabled = $false",
    "$script:grey.Location = New-Object System.Drawing.Point(20,110)",
    "$script:grey.Size = New-Object System.Drawing.Size(160,30)",
    "$script:grey.Add_Click({ $script:tb.Text = 'must-not-happen' })",
    "[void]$f.Controls.Add($script:btn)",
    "[void]$f.Controls.Add($script:grey)",
    "[void]$f.Controls.Add($script:tb)",
    "$prev = [Fore]::GetForegroundWindow()",
    "$f.Show()",
    "Start-Sleep -Milliseconds 150",
    "[void][Fore]::SetForegroundWindow($prev)",
    "$timer = New-Object System.Windows.Forms.Timer",
    "$timer.Interval = 300",
    "$timer.Add_Tick({ try { [System.IO.File]::WriteAllText('" + mirrorFile + "', $script:tb.Text) } catch {} })",
    "$timer.Start()",
    "[Console]::Out.WriteLine('shown')",
    "[Console]::Out.Flush()",
    "[System.Windows.Forms.Application]::Run($f)",
  ].join("\r\n");
}

interface ProbeWindow {
  hit: boolean;
  hwnd?: number;
  rect?: QuietRect;
  raw: string;
}

/**
 * 窗口现在在 UIA 里的样子：句柄、矩形、是否被 UIA 当成隐藏。
 *
 * 失败时把「到底哪一步空手」分开说：MISS 是标题没出现（窗口没起来或还没进树），
 * 解析不过就是 PowerShell 自己错了。三种情况在报错里必须能分开，不用猜。
 */
async function probeWindow(title: string): Promise<ProbeWindow> {
  const command =
    uiaHead() +
    findWindowExpr(title) +
    "$c=$w.Current; $r=$c.BoundingRectangle; " +
    "'HIT hwnd=' + $c.NativeWindowHandle + ' x=' + [int]$r.X + ' y=' + [int]$r.Y + ' w=' + [int]$r.Width + ' h=' + [int]$r.Height + ' off=' + $c.IsOffscreen";
  const shell = await powershell(command);
  if (!shell.ok || !shell.out.startsWith("HIT")) {
    // findWindowExpr 找不到窗口时会 exit 1（execFile 因此报错），那不是"探针坏了"，
    // 是"窗口还没出现"——两种情况的区别就在 stdout 里那句话
    if (shell.out.includes("MISS")) return { hit: false, raw: "MISS（标题还没出现在 UIA 顶层里）" };
    return { hit: false, raw: "PowerShell 失败：" + shell.out + " / " + shell.err };
  }
  const read = (key: string): number => Number(new RegExp(key + "=(-?\\d+)", "u").exec(shell.out)?.[1] ?? Number.NaN);
  return {
    hit: true,
    hwnd: read("hwnd"),
    rect: { x: read("x"), y: read("y"), width: read("w"), height: read("h") },
    raw: shell.out,
  };
}

/**
 * 起一个屏幕外的静默窗口，并等到 UIA 真的看得见它才返回。
 *
 * 返回之后窗口就一直在那儿（消息循环跑在子进程里），用例拿 title 当 window 参数：
 * 结束时必须 stop()。
 */
export interface QuietOptions {
  /**
   * 用哪种界面做靶子。默认 wpf。
   *
   * winforms = 经典 Win32 那一类界面（UIA 里是 Pane + 零模式），专门用来守
   * 「UIA 干不了 → 退到 MSAA」这条兜底。
   */
  host?: "wpf" | "winforms";
}

export async function startQuietWindow(options: QuietOptions = {}): Promise<QuietWindow> {
  const foregroundBefore = await foregroundHandle();
  const title = TITLE_PREFIX + randomBytes(3).toString("hex");
  const dir = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-quiet-"));
  const scriptPath = join(dir, "quiet-window.ps1");
  // 纯 ASCII：Windows PowerShell 5.1 按 ANSI 读 .ps1，混进中文会整段乱码（见文件头）
  const host = options.host ?? "wpf";
  const mirrorPath = join(dir, "mirror.txt");
  writeFileSync(
    scriptPath,
    host === "winforms" ? buildWinFormsScript(title, mirrorPath) : buildScript(title),
    "ascii",
  );

  const child: ChildProcess = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  // 夹具自己的过程输出留着：它起不来的时候，「脚本报错了」和「UIA 没看见」要能分开
  let log = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    log += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    log += chunk;
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    // /T 是关键：只杀 powershell 会留下 conhost 之类的子进程，跑到用例结束之后
    await powershell("taskkill /PID " + (child.pid ?? 0) + " /T /F");
    // 等进程真的退出再删目录，否则 Windows 上句柄没放完，删不干净
    await sleep(400);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // 刚退出时句柄可能没放完：临时目录残留不该让用例失败
    }
  };

  child.on("exit", () => {
    if (!stopped) log += "\n（夹具进程提前退出，exit code=" + String(child.exitCode) + "）";
  });

  const startedAt = Date.now();
  let last: ProbeWindow = { hit: false, raw: "还没查过" };
  while (Date.now() - startedAt < READY_TIMEOUT_MS) {
    last = await probeWindow(title);
    if (last.hit) break;
    await sleep(POLL_MS);
  }

  const rect = last.rect;
  if (!last.hit || last.hwnd === undefined || rect === undefined) {
    await stop();
    throw new Error(
      "屏幕外的窗口没进 UIA 树（等了 " + (Date.now() - startedAt) + "ms，标题＝" + title + "）：" + last.raw +
        "\n夹具输出：\n" + log.trim().slice(-800),
    );
  }

  console.log(
    "[cu-quiet] 夹具就绪 " + (Date.now() - startedAt) + "ms 标题＝「" + title + "」hwnd=" + last.hwnd +
      " 位置=" + rect.x + "," + rect.y + " 尺寸=" + rect.width + "x" + rect.height,
  );
  if (rect.x > -1000 || rect.y > -1000) {
    // 窗口被系统挪回可见范围是最要紧的一种意外：它意味着用例会打扰到用户
    console.log("[cu-quiet] 警告：窗口坐标没有落在屏幕外（UIA 报 " + rect.x + "," + rect.y + "）");
  }

  // 关于前台的实测结论（写在这里，省得下一个人以为夹具"多此一举"）：
  //
  // 这台机器上，**每一次**跨进程的 UIA 动作（ValuePattern.SetValue / InvokePattern.Invoke）
  // 都会把 WPF 这个窗口抬成前台窗口——用裸 UIA 探针、完全不经产品，一样会。那是 UIA + WPF
  // 那一侧的脾气，不是产品干的。夹具因此在每次 Activated 之后 350ms 把前台还回"被抬起之前
  // 那个窗口"，两个控件也都设成不接受键盘焦点：用户看不见这个窗口，但它当前台的那一瞬间
  // 用户正在敲的键会落进来（实测抓到过一次：输入框里多出了用户正在打的那几个字）。
  //
  // 代价要说清：这段"还回去"也顺带把**产品**本来会造成的抢前台抹平了——如果有人真的在 act
  // 里加了一句 AppActivate，夹具也会把前台还回去。所以「act 模式里不许出现抢前台调用」这条
  // 性质，真正守着它的是 cu-quiet.spec.ts 里那条静态护栏（act 分支里搜关键字），行为那一半
  // 只能守到"前台没有被第三个窗口拿走"。
  return { title, hwnd: last.hwnd, rect, foregroundBefore, mirrorPath, stop };
}

/**
 * 用 UIA 从窗口里读一个控件的 ValuePattern 值。
 *
 * 这是两条用例的独立证据：工具卡上的「完成」只说明调用没抛异常，值真不真得从控件上读。
 * 读不到时把退路说清楚——窗口没了、控件改名了、控件没有 ValuePattern 是三种不同的失败。
 */
export async function readValue(title: string, name: string): Promise<string> {
  const command =
    uiaHead() +
    findWindowExpr(title) +
    findChildFn() +
    "$el=FindChild $w '" + name + "'; " +
    "if ($null -eq $el) { 'MISSING'; exit 1 }; " +
    "$p=$null; " +
    "if (-not $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p)) { 'NOVALUE'; exit 1 }; " +
    "'VALUE ' + $p.Current.Value";
  const shell = await powershell(command);
  if (!shell.ok || !shell.out.startsWith("VALUE ")) {
    throw new Error("读不回「" + name + "」的值：out=" + shell.out + " err=" + shell.err);
  }
  return shell.out.slice("VALUE ".length);
}

/**
 * 当前前台窗口的句柄。
 *
 * 这就是「有没有抢前台」的唯一硬指标：GetForegroundWindow 一行 P/Invoke 就够。
 * 产品那段脚本里不许出现双引号（它整段经 -Command 传递，命令行转义会把引号吃掉），
 * e2e 这边不受这条约束：Node 直接把 argv 交给 CreateProcessW，"user32.dll" 原样进
 * PowerShell 的单引号字符串。
 *
 * 返回字符串：句柄只用来比「前后是否相同」，不该被当成数字参与运算。
 */
export async function foregroundHandle(): Promise<string> {
  const command =
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; " +
    "public static class Fore { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); }' ; " +
    "[Fore]::GetForegroundWindow().ToInt64().ToString()";
  const shell = await powershell(command);
  if (!shell.ok || !/^\d+$/u.test(shell.out)) {
    throw new Error("取前台窗口句柄失败：out=" + shell.out + " err=" + shell.err);
  }
  return shell.out;
}
