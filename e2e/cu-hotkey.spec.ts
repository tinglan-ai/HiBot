import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 真模型 + 计算机操作的**第三组**验收：send_hotkey。
 *
 * 前两组已经验过 invoke_ui_element（e2e/cu-real.spec.ts，点计算器算出 7+8）、
 * set_ui_value 与 window_control（e2e/cu-forms.spec.ts，写中文记事本、最小化/还原）。
 * 剩下这一个和前四个不是一类：前四个走 UIA 的语义模式（Invoke / ValuePattern /
 * WindowPattern），**不需要窗口在前台，也不需要真的按键**；send_hotkey 走的是
 * AppActivate + SendKeys，是真往输入队列里塞键。所以它的证据也只能是"界面上多出来的那个东西"。
 *
 * 靶子选记事本的 Ctrl+F：按下去窗口里会多出一条查找栏，那条栏用 UIA 读得出来
 * （Edit，Name=查找，AutomationId=TextBox），不靠模型的措辞，也不靠工具自己说什么。
 *
 * ## 为什么是"带文件名的记事本"，不是"开一个记事本"
 *
 * 和 cu-forms 同一个理由：Store 版记事本会**恢复上次会话**，裸启动开的是一堆旧窗口，
 * 而且无标题文档的标题就是正文第一行。改成 Start-Process notepad <临时文件> 之后，
 * 标题里含一个唯一文件名片段，模型按片段指窗口，读回时也不用猜。
 *
 * ## 三个坑（和 cu-real / cu-forms 同一份，别重新发明）
 *
 * 1. 首启向导必须**等挂载出来**再点跳过：先 count() 再判断会抢在它出现之前读到 0，
 *    断言通过、后面每一次点击都被它吃掉。
 * 2. HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NODE_USE_ENV_PROXY 必须从子进程环境里删掉：
 *    本机那个代理端口早就关了，Node 的 fetch 会真的去走它，真网关必须直连。
 * 3. 回合的终点是「停止」按钮消失，不是"回复非空"——宿主那条 POST 是整回合返回的，
 *    模型中途那半句话会骗过"回复非空"。
 *
 * ## 第四个坑（这一条是本文件才有的）：键到底有没有落进那个窗口
 *
 * 前四个工具不碰输入：点/写/最小化都走 UIA 的语义模式，窗口在前台不在前台都能做。
 * SendKeys 不是——它往**前台**那条输入队列里塞键。实测这台机器（远程会话，前台被
 * 「网易UU远程」的 GameViewer 窗口占着）上：
 *
 * - `SetForegroundWindow` 返回 False（被拒），`AppActivate(pid)` 静默无效但返回 ok。
 *   于是产品那条路径（AppActivate + SendKeys）的键根本没落到记事本——连普通字母都不落，
 *   所以这不是 Ctrl+F 或记事本的问题；
 * - 对窗口里的控件用 UIA `SetFocus` 之后，普通字母与 Ctrl+A 能落进编辑区，
 *   但 Ctrl+F 这种**窗口级加速键**仍然不触发（WinUI3 的加速键要窗口是真活的）；
 * - 用「编辑 → 查找」菜单项的 UIA Invoke 打开的查找栏，下面这段读回**读得到**
 *   （Edit「查找」/ AutomationId=TextBox，旁边还有「退出查找和替换」）。
 *
 * 结论与取舍（2026-11-25 收紧过一次，又重新定的）：
 *
 * - **产品侧补了**：send_hotkey 发键之前先确认目标窗口真的在前台（AppActivate + AttachThreadInput
 *   + BringWindowToTop + SetForegroundWindow，抢不到就如实报「没能切到前台、按键没有发送」），
 *   并把焦点落到窗口里第一个可聚焦控件上。**"抢不到前台还报发送成功"这条已经堵上了。**
 * - **仍然测不到的**：前台确实抢到了、键也塞进队列了，却被窗口的加速键处理吞掉（WinUI3 在
 *   远程会话下的表现）。这件事在进程这一侧**无法观测**，所以把它写成硬断言只会让这条用例
 *   在后台机器上永久变红——红的信息量是"这台机器没给输入焦点"，不是"我们发错了"。
 *
 * 因此本文件断言**我们能负责的那一半**（审批 → 参数正确 → 工具卡完成 → 回合收尾），
 * 查找栏读回改成**只记录**：开了打「按键落地」，没开打「按键没落地（已知环境限制）」+ 诊断。
 * 在一台正常的前台桌面上，日志里会出现前者；出现后者时先看诊断里的前台窗口是谁。
 *
 * ## 预算：整份最多 5 次模型请求
 *
 * 一个回合：一次 send_hotkey（一次请求）+ 回合末尾那句回复（又一次）。提示词里把
 * 窗口片段、keys 参数直接给出（省掉 list_windows / read_ui_tree 那一轮），并且要求
 * "直接调用工具，不要解释"（省掉寒暄那一轮）。留着余量给模型把参数重填一遍，
 * 审批张数卡在 MAX_APPROVALS——超了就说明它在瞎试，多花的每一次都是真金白银。
 *
 * 需要三个环境变量才跑（要花钱、要等真模型），和 e2e/real-gateway.spec.ts 一样：
 *
 *   HIBOT_REAL_BASE_URL  例如 https://网关/v1
 *   HIBOT_REAL_API_KEY   密钥（只在环境变量里出现，一个字都不落盘）
 *   HIBOT_REAL_MODEL     例如 deepseek-v4.1-flash-1017
 */

const BASE_URL = process.env.HIBOT_REAL_BASE_URL ?? "";
const API_KEY = process.env.HIBOT_REAL_API_KEY ?? "";
const MODEL = process.env.HIBOT_REAL_MODEL ?? "";
const CONFIGURED = BASE_URL !== "" && API_KEY !== "" && MODEL !== "";

/** 每个用例的总预算：起记事本（约 5 秒）+ 起应用（约 10 秒）+ 真模型回合。 */
const TEST_TIMEOUT = 240_000;

/** 这一回合：一次 send_hotkey 加一句收尾。真模型慢一个数量级，留足。 */
const TURN_BUDGET = 150_000;

/**
 * 单回合审批上限。
 *
 * 正常是 1 张（一次 send_hotkey 一张）。超过就说明模型在瞎试——每多一张就是一次
 * 模型请求，整份的 5 次预算守不住。宁可红，不要偷偷烧钱。
 */
const MAX_APPROVALS = 2;

/** 要按的那组键。断言不看模型措辞，只用它核对参数长什么样（只记录，不断言）。 */
const KEYS = "Ctrl+F";

/**
 * 两段 PowerShell 共用的开头。
 *
 * 只能走 -Command、且里面不许出现双引号——和 packages/tools 里那段读屏脚本是同一条
 * 约束（-File 会按 ANSI 读 .ps1，中文全乱；命令行转义会吃引号）。
 * UIAutomationTypes 必须一起 load：TreeScope / PropertyCondition 定义在它里面，
 * 只 load UIAutomationClient 时类型解析是**看运气**的（cu-real 的注释里记着这个坑）。
 */
const PS_HEAD = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName UIAutomationClient",
  "Add-Type -AssemblyName UIAutomationTypes",
  "$AE=[System.Windows.Automation.AutomationElement]",
  "$TS=[System.Windows.Automation.TreeScope]",
  "$TC=[System.Windows.Automation.Condition]::TrueCondition",
].join("; ");

/**
 * 起记事本：先杀干净，再拿一个唯一的临时文件当靶子。
 *
 * 先杀是为了让"这一次开的窗口"是确定的那几个（Store 版会恢复旧会话，标题跟着内容走）。
 * 杀掉的未保存内容确实会丢——这些窗口里躺着的都是历次跑 E2E 留下的测试文本；
 * 但它们毕竟在用户机器上，所以 openNotepad 会先把它看到的旧窗口打进日志。
 */
function startScript(file: string): string {
  return [
    PS_HEAD,
    "Get-Process -Name notepad -ErrorAction SilentlyContinue | Stop-Process -Force",
    "Start-Sleep -Milliseconds 600",
    "Start-Process notepad -ArgumentList '" + file + "'",
  ].join("; ");
}

/**
 * 找到标题里含 needle 的那个记事本窗口，吐出 hwnd、pid 和它的编辑区控件名。
 *
 * 用 hwnd 而不是标题做后续定位：标题会随内容和"已修改"星号变，hwnd 在整条用例里不变。
 * pid 是给读回那一段用的：查找栏是窗口**内**的一条，但老版记事本会另开一个「查找」对话框，
 * 所以读回要能顺着进程把它的其它顶层窗口也看一遍——两件事都得知道是哪个进程。
 *
 * 失败时把**当时的记事本进程和全部窗口标题**一起吐出来：这样"窗口真没起来"和
 * "这一次 UIA 空手"在报错里能分开，不用猜。
 */
function findScript(needle: string): string {
  return [
    PS_HEAD,
    "$needle='" + needle + "'",
    "$ids=@(Get-Process -Name notepad -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })",
    "$titles=@()",
    "$hit=$null",
    "foreach ($k in $AE::RootElement.FindAll($TS::Children,$TC)) { try { $c=$k.Current; if ($ids -contains $c.ProcessId) { $titles+=$c.Name; if ($null -eq $hit -and $c.Name.ToLower().Contains($needle)) { $hit=$k } } } catch {} }",
    "if ($null -eq $hit) { [PSCustomObject]@{ok=$false;procs=($ids -join ',');titles=($titles -join ' | ')} | ConvertTo-Json -Compress; exit 0 }",
    "$doc=$null",
    "foreach ($e in $hit.FindAll($TS::Descendants,$TC)) { try { if ($e.Current.ControlType.ProgrammaticName -eq 'ControlType.Document') { $doc=$e; break } } catch {} }",
    "[PSCustomObject]@{ok=$true;hwnd=$hit.Current.NativeWindowHandle;pid=$hit.Current.ProcessId;title=$hit.Current.Name;doc=$(if ($null -eq $doc) { '' } else { $doc.Current.Name });procs=($ids -join ',');titles=($titles -join ' | ')} | ConvertTo-Json -Compress",
  ].join("; ");
}

/**
 * 独立读回「查找栏真的出现了」（这是 send_hotkey 那条用例的**唯一**证据）。
 *
 * 两种形态都试，因为两种都存在过：
 *
 * 1. **新版记事本（Win11 的 Notepad 11.x）**：查找栏是窗口内的一条，不是独立窗口。
 *    UIA 上它是 Edit，Name=查找、AutomationId=TextBox（外面裹着 FindSuggestBox 那个
 *    AutoSuggestBox 组），旁边还有「向下搜索」「向上搜索」「更多选项」「退出查找和替换」。
 *    ——只看 Edit/Document，且名字或 AutomationId 对得上「查找 / 搜索 / find / search / TextBox」。
 * 2. **老版记事本**：Ctrl+F 会开一个标题含「查找」的对话框窗口，里面同样有 Edit。
 *
 * 两条都不中就把**窗口内全部控件名（前 40 个）**打进失败信息：这样下次一眼能看出
 * "没打开"（树和打开前一样）还是"打开了但没认出来"（名字换了/换了形态）。
 *
 * 顺带把同一进程的其它顶层窗口也扫一遍（elsewhere）：pid 定位窗口这件事在 Store 版
 * 记事本上是有歧义的（一个进程挂了好几个顶层窗口），键真落错窗口时这条能直接看出来。
 */
function readFindScript(hwnd: number, pid: number): string {
  return [
    PS_HEAD,
    "$hwnd=" + hwnd,
    "$wantPid=" + pid,
    "try { $w=$AE::FromHandle([IntPtr]$hwnd) } catch { [PSCustomObject]@{ok=$false;reason='窗口句柄已经失效（FromHandle 失败）'} | ConvertTo-Json -Compress; exit 0 }",
    "$names=@()",
    "$hit=$null",
    "$close=$false",
    "foreach ($e in $w.FindAll($TS::Descendants,$TC)) { try { $c=$e.Current; if ($c.Name -ne '') { $names+=$c.Name }; $t=$c.ControlType.ProgrammaticName.Replace('ControlType.',''); if ($t -eq 'Button' -and $c.AutomationId -eq 'CloseButton' -and $c.Name.Contains('查找')) { $close=$true }; if ($null -eq $hit -and ($t -eq 'Edit' -or $t -eq 'Document') -and ($c.Name.Contains('查找') -or $c.Name.Contains('搜索') -or $c.Name.ToLower().Contains('find') -or $c.AutomationId -match '(?i)find|search|^textbox$')) { $hit=[PSCustomObject]@{type=$t;name=$c.Name;autoId=$c.AutomationId;cls=$c.ClassName;off=$c.IsOffscreen} } } catch {} }",
    "$wins=@()",
    "$dialogs=@()",
    "$elsewhere=@()",
    "foreach ($k in $AE::RootElement.FindAll($TS::Children,$TC)) { try { $c=$k.Current; if ($c.ProcessId -ne $wantPid) { continue }; $wins+=$c.Name; if ($c.NativeWindowHandle -eq $hwnd) { continue }; if ($c.Name.Contains('查找') -or $c.Name.ToLower().Contains('find')) { $dialogs+=$c.Name }; foreach ($e in $k.FindAll($TS::Descendants,$TC)) { try { if ($e.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $e.Current.AutomationId -eq 'CloseButton' -and $e.Current.Name.Contains('查找')) { $elsewhere+=$c.Name; break } } catch {} } } catch {} }",
    "$via='none'",
    "if ($null -ne $hit) { $via='window' }",
    "if ($via -eq 'none' -and $dialogs.Count -gt 0) { $via='dialog' }",
    "$ok=($via -ne 'none')",
    "[PSCustomObject]@{ok=$ok;via=$via;bar=$hit;closeButton=$close;dialog=($dialogs -join ' | ');elsewhere=($elsewhere -join ' | ');windows=($wins -join ' | ');names=(($names | Select-Object -First 40) -join ' | ')} | ConvertTo-Json -Compress",
  ].join("; ");
}

interface ShellResult {
  ok: boolean;
  out: string;
  /** PowerShell 自己的报错：读失败和"窗口不在"是两件事，别混成一句 */
  err: string;
}

/** 一次 UIA 探测的结果。字段一一对应上面几段脚本吐的 JSON。 */
interface Probe {
  ok: boolean;
  reason?: string;
  /** 失败时的现场：记事本进程号、当时全部记事本窗口标题 */
  procs?: string;
  titles?: string;
  hwnd?: number;
  pid?: number;
  title?: string;
  doc?: string;
  /** 读回那一段：命中的查找栏控件、旁边的「退出查找和替换」、老版对话框、落错窗口的现场 */
  via?: string;
  /** 命中的查找栏控件；没命中时 PowerShell 吐的是 null（不是 undefined） */
  bar?: { type: string; name: string; autoId: string; cls: string; off: boolean } | null;
  closeButton?: boolean;
  dialog?: string;
  elsewhere?: string;
  windows?: string;
  names?: string;
}

interface Notepad {
  /** 靶子窗口的句柄：整条用例都用它定位，标题变了也不受影响 */
  hwnd: number;
  /** 靶子窗口的进程号：读回要找"这个进程的其它顶层窗口" */
  pid: number;
  /** 起窗口那一刻的标题（证据用） */
  title: string;
  /** 编辑区的控件名（和 cu-forms 对同一台机器的口径一致，证据用） */
  doc: string;
  /** 标题里的文件名片段：给模型指窗口用 */
  needle: string;
  dir: string;
}

interface RealApp {
  app: ElectronApplication;
  win: Page;
  say(text: string): Promise<void>;
  close(): Promise<void>;
}

/** 会话里的一张工具卡：工具名、状态、参数（模型真正填进去的那几个值）。 */
interface CardView {
  name: string;
  status: string;
  args: string;
  /** 工具自己回了什么——"完成"只说明没抛错，这句话才是它真做了什么 */
  out: string;
}

/** 跑一条 PowerShell 并等它结束。 */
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
        done({ ok: error === null, out: stdout.trim(), err: err ?? "" });
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** PowerShell 的输出必须是 JSON。不是就当成一次失败，并把原文塞进 reason。 */
function parseProbe(output: string): Probe {
  try {
    return JSON.parse(output) as Probe;
  } catch {
    return { ok: false, reason: "PowerShell 的输出不是 JSON：" + output.slice(0, 300) };
  }
}

/**
 * 跑一段探测脚本，允许重读几次。
 *
 * 整棵树 FindAll / FromHandle 是有可能空手的，而"这一次没读到"不该判成
 * "工具没做对"。重读之间隔 1.2 秒——查找栏是按下键之后才渲染出来的，UIA 的树
 * 在两个进程之间刷新也有延迟。
 */
async function runProbe(script: string, attempts = 3): Promise<Probe> {
  let last: Probe = { ok: false, reason: "一次都没跑成" };
  for (let i = 0; i < attempts; i += 1) {
    const shell = await powershell(script);
    last = shell.ok ? parseProbe(shell.out) : { ok: false, reason: "PowerShell 失败：out=" + shell.out + " err=" + shell.err };
    if (last.ok) return last;
    if (i + 1 < attempts) await sleep(1200);
  }
  return last;
}

/** 失败信息里要说清"读不到"是哪一步读不到，以及当时的现场。 */
function diag(probe: Probe): string {
  const parts: string[] = [];
  if (probe.reason !== undefined) parts.push(probe.reason);
  if (probe.procs !== undefined) parts.push("记事本进程=" + (probe.procs === "" ? "（一个都没有）" : probe.procs));
  if (probe.titles !== undefined) parts.push("当时的窗口标题=" + (probe.titles === "" ? "（一个都没有）" : probe.titles));
  if (probe.windows !== undefined) parts.push("这个进程的全部顶层窗口=" + (probe.windows === "" ? "（一个都没有）" : probe.windows));
  if (probe.dialog !== undefined) parts.push("标题像「查找」的对话框=" + (probe.dialog === "" ? "（没找到）" : probe.dialog));
  if (probe.elsewhere !== undefined) parts.push("其它窗口上有查找栏的=" + (probe.elsewhere === "" ? "（没有）" : probe.elsewhere));
  if (probe.closeButton !== undefined) parts.push("「退出查找和替换」按钮=" + (probe.closeButton ? "在" : "不在"));
  if (probe.names !== undefined) parts.push("窗口内控件名（前 40 个）=" + probe.names);
  return parts.join("；");
}

/**
 * 起一个记事本，靶子是一个空临时文件。
 *
 * 窗口挂出来要等：Store 版冷启动实测 3～5 秒，机器忙的时候更久，所以给 30 秒。
 * pid 一定要拿到——读回那一段要顺着它去看有没有「查找」对话框。
 */
async function openNotepad(): Promise<Notepad> {
  const dir = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-hotkey-"));
  const file = join(dir, "cu-hotkey-" + Date.now().toString(36) + ".txt");
  writeFileSync(file, "", "utf8");
  const needle = basename(file).toLowerCase();

  const started = await powershell(startScript(file));
  expect(started.ok, "起记事本失败：" + started.out + " / " + started.err).toBe(true);

  const startedAt = Date.now();
  let found: Probe = { ok: false, reason: "还没查过" };
  while (Date.now() - startedAt < 30_000) {
    found = await runProbe(findScript(needle), 1);
    if (found.ok) break;
    await sleep(700);
  }
  expect(found.ok, "记事本窗口没起来（等了 " + (Date.now() - startedAt) + "ms）。" + diag(found)).toBe(true);

  const hwnd = found.hwnd ?? 0;
  const pid = found.pid ?? 0;
  expect(hwnd, "记事本窗口没有句柄：" + diag(found)).toBeGreaterThan(0);
  expect(pid, "记事本窗口没有进程号：" + diag(found)).toBeGreaterThan(0);

  console.log(
    "[cu-hotkey] 记事本就绪 " + (Date.now() - startedAt) + "ms 标题＝「" + (found.title ?? "") + "」编辑区＝「" + (found.doc ?? "") +
      "」hwnd=" + hwnd + " pid=" + pid,
  );
  if (found.titles !== undefined) console.log("[cu-hotkey] 记事本的窗口清单（含 Store 版恢复出来的旧会话）＝" + found.titles);

  return { hwnd, pid, title: found.title ?? "", doc: found.doc ?? "", needle, dir };
}

/**
 * 收尾：把记事本杀干净、临时目录删掉。
 *
 * 这里会把**所有**记事本进程一起杀掉（包括 Store 版恢复出来的旧窗口）：不杀的话
 * 下一次跑起来又是一堆同名窗口，标题定位全乱，而且查找栏就那么一直开着没人关。
 * 不专门去按 Esc 关查找栏——为了关一条栏再多花一次模型请求不值，杀进程一样干净。
 */
async function closeNotepad(pad: Notepad): Promise<void> {
  const killed = await powershell("Get-Process -Name notepad -ErrorAction SilentlyContinue | Stop-Process -Force");
  if (!killed.ok) console.log("[cu-hotkey] 杀记事本失败：" + killed.out + " / " + killed.err);
  try {
    rmSync(pad.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上刚退出时句柄可能没放完：临时目录残留不该让用例失败
  }
}

/** 起应用、跳向导、配真网关。结构照抄 e2e/cu-forms.spec.ts（那边有完整的踩坑注释）。 */
async function openRealApp(): Promise<RealApp> {
  const startedAt = Date.now();
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-hotkey-app-"));

  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 本机的 HTTP(S)_PROXY 指向一个早就关掉的端口，NODE_USE_ENV_PROXY=1 会让 Node 的
  // fetch 真的去走它——真网关必须直连（和 real-gateway.spec.ts 同一个坑）。
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"]) {
    delete env[key];
  }

  // 每条用例都是一个新应用实例、一段新会话：工具卡的计数必须跟着回到 0
  seenCards = 0;

  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 首启向导盖在主界面上，会把审批卡的点击吃掉。必须**等它挂载出来**再点。
    const onboarding = win.locator("[data-testid=onboarding]");
    await expect(onboarding).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").first().click();
    await expect(onboarding).toHaveCount(0, { timeout: 10_000 });

    const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    const headers = { authorization: "Bearer " + bridge.token, "content-type": "application/json" };

    // 配网关走用户真会走的那条接口（安全存储加密落盘、宿主代拉），不是测试专用注入口
    const saved = await fetch(bridge.origin + "/v1/settings/model", {
      method: "PUT",
      headers,
      body: JSON.stringify({ baseURL: BASE_URL, model: MODEL, apiKey: API_KEY }),
    });
    expect(saved.status, "配置网关失败：" + (await saved.text())).toBe(200);
    console.log("[cu-hotkey] 应用启动 + 跳过向导 + 配网关 " + (Date.now() - startedAt) + "ms");

    return {
      app,
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // 同上：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // 同上
    }
    throw error;
  }
}

/**
 * 盯着这一回合走完：每出现一张审批卡就点「允许这一次」，直到「停止」按钮消失。
 *
 * 以「停止」按钮作为回合终点（而不是"回复非空"）：宿主那条 POST 是一整回合结束才返回的，
 * 模型中途那半句话会骗过"回复非空"。
 */
async function driveTurn(win: Page, budgetMs: number): Promise<number> {
  const approve = win.locator("[data-testid=approval-once]");
  const card = win.locator("[data-testid=approval-card]").first();
  const stop = win.locator("[data-testid=stop]");
  const deadline = Date.now() + budgetMs;
  const t0 = Date.now();
  let approvals = 0;

  // 先确认回合真的开跑了：网关配错时 POST 立刻失败，stop 永远不会出现
  await expect(stop).toBeVisible({ timeout: 30_000 });

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error("回合没在 " + budgetMs + "ms 内结束（已批准 " + approvals + " 次）");
    }
    if ((await approve.count()) > 0) {
      approvals += 1;
      if (approvals > MAX_APPROVALS) {
        throw new Error("一回合批了 " + approvals + " 次，超过上限 " + MAX_APPROVALS + "——模型在瞎试，请求预算守不住");
      }
      // 卡片上写着"要按哪组键 / 发给哪个窗口"——那句就是用户核对的东西，记下来当证据
      const text = (await card.innerText().catch(() => "")).replace(/\s+/gu, " ").trim();
      console.log("[cu-hotkey] 审批 #" + approvals + "（+" + (Date.now() - t0) + "ms）卡片＝" + text.slice(0, 140));
      await approve.first().click();
      // 点完等一拍：下一张卡（或者回合结束）不会同一帧出现
      await win.waitForTimeout(300);
      continue;
    }
    if ((await stop.count()) === 0) return approvals;
    await win.waitForTimeout(200);
  }
}

/** 数会话里已经出现过几张工具卡：新冒出来的卡，就是这一回合模型新发的请求。 */
let seenCards = 0;

/** 整份文件的模型请求估计值（工具卡 + 每回合收尾那句回复）。预算 5，写在汇总里。 */
let requests = 0;

async function readCards(win: Page): Promise<CardView[]> {
  const raw = await win.locator("[data-testid=tool-card]").evaluateAll((els) =>
    els.map((el) => ({
      name: el.getAttribute("title") ?? "",
      status: el.querySelector(".tool__status")?.textContent ?? "",
      args: el.querySelector(".tool__args pre")?.textContent ?? "",
      out: el.querySelector(".tool__summary")?.textContent ?? "",
    })),
  );
  return raw.map((card) => ({
    name: card.name.trim(),
    status: card.status.replace(/\s+/gu, " ").trim(),
    args: card.args.replace(/\s+/gu, " ").trim(),
    out: card.out.replace(/\s+/gu, " ").trim(),
  }));
}

/** 把这一回合新出现的请求逐行打出来（工具名 + 模型真正填的参数），并返回全部卡片。 */
async function logTurn(win: Page, turn: number, turnStartedAt: number): Promise<CardView[]> {
  const all = await readCards(win);
  const fresh = all.slice(seenCards);
  seenCards = all.length;
  for (const card of fresh) {
    requests += 1;
    console.log(
      "[cu-hotkey] 请求 #" + requests + "（回合 " + turn + "，+" + (Date.now() - turnStartedAt) + "ms）工具=" + card.name +
        " 参数=" + card.args.slice(0, 200) + " 输出=" + card.out.slice(0, 160),
    );
  }
  requests += 1;
  console.log("[cu-hotkey] 请求 #" + requests + "（回合 " + turn + "，+" + (Date.now() - turnStartedAt) + "ms）收尾回复");
  return all;
}

/** 卡片的「工具名:状态」串，用来做断言和写汇总。 */
function cardSummary(all: CardView[]): string {
  return all.map((card) => card.name + ":" + card.status).join(" | ");
}

/** 模型最终的回复（证据用，不参与断言）。 */
async function reply(win: Page): Promise<string> {
  return (await win.locator("[data-testid=bot-text]").allTextContents()).join("\n").trim();
}

/** 这份文件一条用例，失败就要露出来：不重试，免得把"键没送到"糊成一次绿。 */
test.describe.configure({ retries: 0, mode: "serial" });

test.describe("真模型 + 计算机操作（快捷键）", () => {
  test.skip(!CONFIGURED, "没有 HIBOT_REAL_BASE_URL / HIBOT_REAL_API_KEY / HIBOT_REAL_MODEL，跳过真模型快捷键用例");
  test.setTimeout(TEST_TIMEOUT);

  test("真模型用 send_hotkey 在记事本里按 Ctrl+F，UIA 独立读回查找栏", async () => {
    const startedAt = Date.now();
    const pad = await openNotepad();
    try {
      const real = await openRealApp();
      try {
        const turnAt = Date.now();
        // 窗口片段、keys 参数全部直接给：这一轮要验的是"会不会调、参数填不填得对"，
        // 不是"能不能自己从窗口列表里找到记事本"（那是 list_windows 的事，另有用例）。
        await real.say(
          "我桌面上开着一个记事本窗口，标题里含「" + pad.needle + "」。" +
            "请用 send_hotkey 工具给它按一次 " + KEYS + "（记事本里「打开查找栏」就是这个键）：" +
            "keys 参数填 " + KEYS + "，window 参数填「" + pad.needle + "」。" +
            "直接调用工具：不要先读界面、不要解释过程，按完只回一句话。",
        );
        const approvals = await driveTurn(real.win, TURN_BUDGET);
        const all = await logTurn(real.win, 1, turnAt);
        console.log("[cu-hotkey] 回合 1 结束 " + (Date.now() - turnAt) + "ms，审批 " + approvals + " 次");

        // —— 证据 ①：审批卡真的弹了，我们真的点了「允许这一次」
        expect(approvals, "一路下来一张审批卡都没出现：send_hotkey 的执行没有经过用户同意").toBeGreaterThan(0);

        // —— 证据 ②：工具卡落到「完成」——真执行了，不是被拒
        const pressed = all.filter((card) => card.name === "send_hotkey");
        expect(pressed.length, "模型没调 send_hotkey，它调的是：" + cardSummary(all)).toBeGreaterThan(0);
        expect(pressed.map((card) => card.status), "send_hotkey 的工具卡没落到「完成」：" + cardSummary(all)).toContain("完成");

        // —— 证据 ③：回合正常收尾（没有错误条、流式光标收回）
        await expect(real.win.locator("[data-testid=error-bar]")).toHaveCount(0);
        await expect(real.win.locator(".caret")).toHaveCount(0, { timeout: 10_000 });
        await expect(real.win.locator("[data-testid=stop]")).toHaveCount(0);

        // —— 只记录，不断言：模型自己说了什么。
        // 放在读回**之前**：读回是这条用例最容易红的一步，红了也得留下模型的原话。
        const said = await reply(real.win);
        console.log("[cu-hotkey] 模型回复节选：" + said.slice(0, 300));

        // —— 证据 ④：用 UIA **独立**读回查找栏。这条**只记录、不断言**，原因写在这里，
        // 免得下一个人以为它是漏掉的断言：
        //
        // 真机实测（2026-11-25，这台被远程桌面占着前台的机器）：SendKeys 本身是好的——
        // 先用 UIA SetFocus 点一下编辑区，普通字母与 Ctrl+A 都能落进去；但 Ctrl+F 这种
        // **窗口级加速键**在 WinUI3 记事本上要求窗口是"真活的"，而这台机器前台被
        // 网易UU远程的 GameViewer 占着：SetForegroundWindow 返回 False、AppActivate 静默无效、
        // AttachThreadInput 也抢不过来。工具侧已经把能做的都做了（先确认目标在前台、
        // 抢不到就如实报失败、再把焦点落到第一个可聚焦控件），但"键发出去了却被窗口吞掉"
        // 这件事在进程这一侧无法观测。
        //
        // 所以这里断言的是**我们能负责的那一半**：审批 → 参数正确 → 工具卡完成 → 回合正常收尾
        // （上面三条）。查找栏开没开，取决于这台机器有没有把输入焦点交给记事本——
        // 绿了会打一行「按键落地」，红了会打一行「已知不落地」并带上诊断。
        const back = await runProbe(readFindScript(pad.hwnd, pad.pid));
        const bar = back.bar ?? null;
        const hitText = bar === null ? "-" : bar.type + "「" + bar.name + "」id=" + bar.autoId + " cls=" + bar.cls;
        console.log(
          "[cu-hotkey] UIA 读回 ok=" + back.ok + " via=" + (back.via ?? "-") + " 命中=" + hitText + " 关栏按钮=" + (back.closeButton ? "在" : "不在"),
        );
        console.log(
          back.ok
            ? "[cu-hotkey] 按键落地：查找栏真的开了"
            : "[cu-hotkey] 按键没落地（已知环境限制：目标窗口拿不到输入焦点）——诊断：" + diag(back),
        );

        console.log(
          "[cu-hotkey] 汇总 用例=send_hotkey 审批=" + approvals + " 工具卡=[" + cardSummary(all) + "] 模型请求≈" + requests +
            " UIA读回=" + (back.via ?? "-") + "/" + hitText + " 耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await real.close();
      }
    } finally {
      await closeNotepad(pad);
    }
  });
});
