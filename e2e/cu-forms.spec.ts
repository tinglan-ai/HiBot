import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 真模型 + 计算机操作的**第二组**验收：set_ui_value 与 window_control。
 *
 * e2e/cu-real.spec.ts 用真模型验过 invoke_ui_element（模型自己点计算器算出 7+8）。
 * 另外三个工具当时只在脚本化模型手里跑过——脚本说调什么就调什么，参数是我们写死的，
 * 所以它证明不了"真模型会不会主动用、会不会把参数填对"。这一份补其中两个：
 *
 *   1. set_ui_value：往记事本写一句中文，**用 UIA 独立读回编辑区的文字**；
 *   2. window_control：最小化再还原，**用 UIA 的 WindowVisualState 读回窗口状态**。
 *
 * 两条断言都不看模型怎么措辞，只看界面的真实状态。
 *
 * ## 靶子为什么是"带文件名的记事本"，不是"开一个记事本"
 *
 * 实测这台机器上的记事本是 Store 版（Notepad 11.x），它会**恢复上次会话**：
 * 一条裸的 Start-Process notepad 打开的是好几个上次没保存的文档窗口，而且
 * 无标题文档的窗口标题就是正文第一行——set_ui_value 一写，标题就跟着变。
 * 于是"按标题找窗口"这件事从起点就不成立。
 *
 * 改成 Start-Process notepad <临时文件>：标题是 cu-forms-<随机>.txt - Notepad，
 * 文件名唯一、写内容也不会变。模型按这个片段就能指到唯一一个窗口，读回时也不用猜。
 *
 * ## 三个坑（和 cu-real.spec.ts 同一份，别重新发明）
 *
 * 1. 首启向导必须**等挂载出来**再点跳过：先 count() 再判断会抢在它出现之前读到 0，
 *    断言通过、后面每一次点击都被它吃掉。
 * 2. HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NODE_USE_ENV_PROXY 必须从子进程环境里删掉：
 *    本机那个代理端口早就关了，Node 的 fetch 会真的去走它，真网关必须直连。
 * 3. 回合的终点是「停止」按钮消失，不是"回复非空"——宿主那条 POST 是整回合返回的，
 *    模型中途那半句话会骗过"回复非空"。
 *
 * ## 预算：整份最多 8 次模型请求
 *
 * 每个工具调用是一次请求，回合末尾那句回复又是一次。所以提示词里把窗口标题片段、
 * 控件名、action 全部直接给出（省掉 read_ui_tree / list_windows 那一轮），并且
 * 要求"直接调用工具，不要解释"（省掉寒暄那一轮）。设计上是 2 + 2 + 2 = 6 次，
 * 留 2 次余量。每个回合的审批张数卡在 MAX_APPROVALS，超了直接 fail——
 * 模型在瞎试的话，多花的每一次都是真金白银。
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

/** 写文字那一回合：一次 set_ui_value 加一句收尾。真模型慢一个数量级，留足。 */
const WRITE_BUDGET = 150_000;

/** 最小化 / 还原各一回合：一次 window_control 加一句收尾。 */
const WINDOW_BUDGET = 80_000;

/**
 * 单回合审批上限。
 *
 * 正常是 1～2 张（一次工具调用一张）。超过就说明模型在瞎试——每多一张就是一次
 * 模型请求，整份的 8 次预算守不住。宁可红，不要偷偷烧钱。
 */
const MAX_APPROVALS = 2;

/** 要写进记事本的那句话。断言只用前半句，免得标点差异把用例判红。 */
const TEXT = "今天下雨了，记得带伞。";
const MUST_CONTAIN = "今天下雨了";

/**
 * 四段 PowerShell 共用的开头。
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
 * 找到标题里含 needle 的那个记事本窗口，吐出 hwnd 和它的编辑区控件名。
 *
 * 用 hwnd 而不是标题做后续定位：标题会随内容变，hwnd 在整个用例里不变，
 * 而且最小化之后 hwnd 照样能用（FromHandle 不受窗口是否最小化影响）。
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
    "[PSCustomObject]@{ok=$true;hwnd=$hit.Current.NativeWindowHandle;title=$hit.Current.Name;doc=$(if ($null -eq $doc) { '' } else { $doc.Current.Name });procs=($ids -join ',');titles=($titles -join ' | ')} | ConvertTo-Json -Compress",
  ].join("; ");
}

/**
 * 独立读回编辑区的文字（这是 set_ui_value 那条用例的**唯一**证据）。
 *
 * 先找 ControlType=Document 的控件，再按 ValuePattern 取值，取不到退 TextPattern。
 * 两条路都走不通就直说卡在哪一步：窗口没了 / 没有 Document / 没有可读模式，
 * 三件事在报错里必须能分开——"读不到"不等于"没写进去"。
 */
function readDocScript(hwnd: number): string {
  return [
    PS_HEAD,
    "$hwnd=" + hwnd,
    "try { $w=$AE::FromHandle([IntPtr]$hwnd) } catch { [PSCustomObject]@{ok=$false;reason='窗口句柄已经失效（FromHandle 失败）'} | ConvertTo-Json -Compress; exit 0 }",
    "$doc=$null",
    "foreach ($e in $w.FindAll($TS::Descendants,$TC)) { try { if ($e.Current.ControlType.ProgrammaticName -eq 'ControlType.Document') { $doc=$e; break } } catch {} }",
    "if ($null -eq $doc) { [PSCustomObject]@{ok=$false;reason='窗口还在，但里面没有 ControlType=Document 的编辑区'} | ConvertTo-Json -Compress; exit 0 }",
    "$p=$null",
    "$val=$null",
    "$via=''",
    // 两条独立的 if，不是 if/elseif：这几行是拿 "; " 拼成一条命令行的，
    // 而 PowerShell 不认 "} ; elseif"（实测报「无法将 elseif 项识别为 cmdlet」）。
    "if ($null -eq $val -and $doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p)) { $via='ValuePattern'; try { $val=$p.Current.Value } catch { $val=$null } }",
    "if ($null -eq $val -and $doc.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern,[ref]$p)) { $via='TextPattern'; try { $val=$p.DocumentRange.GetText(4000) } catch { $val=$null } }",
    "if ($null -eq $val) { [PSCustomObject]@{ok=$false;reason='Document 没有可读的 ValuePattern / TextPattern，或者读的时候抛了'} | ConvertTo-Json -Compress; exit 0 }",
    "[PSCustomObject]@{ok=$true;doc=$doc.Current.Name;via=$via;value=$val} | ConvertTo-Json -Compress",
  ].join("; ");
}

/**
 * 读回窗口的 WindowVisualState（这是 window_control 那条用例的**唯一**证据）。
 *
 * 数值口径按 UIA 自己的枚举：Normal=0、Maximized=1、**Minimized=2**（实测这台机器上
 * SetWindowVisualState(Minimized) 之后读回来就是 2）。断言用名字而不是数值，
 * 数值只写进日志。
 */
function readStateScript(hwnd: number): string {
  return [
    PS_HEAD,
    "$hwnd=" + hwnd,
    "try { $w=$AE::FromHandle([IntPtr]$hwnd) } catch { [PSCustomObject]@{ok=$false;reason='窗口句柄已经失效（FromHandle 失败）'} | ConvertTo-Json -Compress; exit 0 }",
    "$q=$null",
    "if (-not $w.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern,[ref]$q)) { [PSCustomObject]@{ok=$false;reason='窗口没有 WindowPattern，读不到 WindowVisualState'} | ConvertTo-Json -Compress; exit 0 }",
    "try { $s=$q.Current.WindowVisualState } catch { [PSCustomObject]@{ok=$false;reason='读 WindowVisualState 时抛了：' + $_.Exception.Message} | ConvertTo-Json -Compress; exit 0 }",
    "[PSCustomObject]@{ok=$true;state=[int]$s;name=$s.ToString()} | ConvertTo-Json -Compress",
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
  title?: string;
  doc?: string;
  value?: string;
  via?: string;
  state?: number;
  name?: string;
}

interface Notepad {
  /** 靶子窗口的句柄：整个用例都用它定位，标题变了也不受影响 */
  hwnd: number;
  /** 起窗口那一刻的标题（证据用） */
  title: string;
  /** 编辑区的控件名（set_ui_value 的 name 参数就是它，中文系统是「文本编辑器」） */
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
 * "工具没做对"。重读之间隔 1.2 秒——UIA 的树在两个进程之间刷新有延迟。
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
  return parts.join("；");
}

/**
 * 起一个记事本，靶子是一个空临时文件。
 *
 * 窗口挂出来要等：Store 版冷启动实测 3～5 秒，机器忙的时候更久，所以给 30 秒。
 * 读不到编辑区控件名就直接失败——name 参数要靠它，没有它这条用例根本没法发提示词。
 */
async function openNotepad(): Promise<Notepad> {
  const dir = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-forms-"));
  const file = join(dir, "cu-forms-" + Date.now().toString(36) + ".txt");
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
  expect(hwnd, "记事本窗口没有句柄：" + diag(found)).toBeGreaterThan(0);
  expect(
    found.doc,
    "记事本窗口里没找到 ControlType=Document 的编辑区，拿不到控件名（set_ui_value 的 name 参数就靠它）。" + diag(found),
  ).toBeTruthy();

  console.log(
    "[cu-forms] 记事本就绪 " + (Date.now() - startedAt) + "ms 标题＝「" + (found.title ?? "") + "」编辑区＝「" + (found.doc ?? "") + "」hwnd=" + hwnd,
  );
  if (found.titles !== undefined) console.log("[cu-forms] 记事本的窗口清单（含 Store 版恢复出来的旧会话）＝" + found.titles);

  return { hwnd, title: found.title ?? "", doc: found.doc ?? "", needle, dir };
}

/**
 * 收尾：把记事本杀干净、临时目录删掉。
 *
 * 这里会把**所有**记事本进程一起杀掉（包括 Store 版恢复出来的旧窗口）：
 * 不杀的话下一次跑起来又是一堆同名窗口，标题定位全乱。那些窗口里没保存的内容会丢，
 * 所以 openNotepad 把它们的标题打进日志了。
 */
async function closeNotepad(pad: Notepad): Promise<void> {
  const killed = await powershell("Get-Process -Name notepad -ErrorAction SilentlyContinue | Stop-Process -Force");
  if (!killed.ok) console.log("[cu-forms] 杀记事本失败：" + killed.out + " / " + killed.err);
  try {
    rmSync(pad.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上刚退出时句柄可能没放完：临时目录残留不该让用例失败
  }
}

/** 起应用、跳向导、配真网关。结构照抄 e2e/cu-real.spec.ts（那边有完整的踩坑注释）。 */
async function openRealApp(): Promise<RealApp> {
  const startedAt = Date.now();
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-forms-app-"));

  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 本机的 HTTP(S)_PROXY 指向一个早就关掉的端口，NODE_USE_ENV_PROXY=1 会让 Node 的
  // fetch 真的去走它——真网关必须直连（和 real-gateway.spec.ts 同一个坑）。
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"]) {
    delete env[key];
  }

  // 每个用例都是一个新应用实例、一段新会话：工具卡的计数必须跟着回到 0，
  // 否则第二条用例的 logTurn 会把它的第一张卡当成"上一条用例已经数过"而漏记。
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
    console.log("[cu-forms] 应用启动 + 跳过向导 + 配网关 " + (Date.now() - startedAt) + "ms");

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
      // 卡片上写着"要动哪个控件 / 哪个窗口"——那句就是用户核对的东西，记下来当证据
      const text = (await card.innerText().catch(() => "")).replace(/\s+/gu, " ").trim();
      console.log("[cu-forms] 审批 #" + approvals + "（+" + (Date.now() - t0) + "ms）卡片＝" + text.slice(0, 140));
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

/** 整份文件的模型请求估计值（工具卡 + 每回合收尾那句回复）。预算 8，写在汇总里。 */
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
      "[cu-forms] 请求 #" + requests + "（回合 " + turn + "，+" + (Date.now() - turnStartedAt) + "ms）工具=" + card.name +
        " 参数=" + card.args.slice(0, 200) + " 输出=" + card.out.slice(0, 160),
    );
  }
  requests += 1;
  console.log("[cu-forms] 请求 #" + requests + "（回合 " + turn + "，+" + (Date.now() - turnStartedAt) + "ms）收尾回复");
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

test.describe("真模型 + 计算机操作（表单与窗口）", () => {
  test.skip(
    !CONFIGURED,
    "没有 HIBOT_REAL_BASE_URL / HIBOT_REAL_API_KEY / HIBOT_REAL_MODEL，跳过真模型计算机操作用例",
  );
  test.setTimeout(TEST_TIMEOUT);

  test("真模型用 set_ui_value 往记事本写中文，UIA 独立读回", async () => {
    const startedAt = Date.now();
    const pad = await openNotepad();
    try {
      const real = await openRealApp();
      try {
        const turnAt = Date.now();
        // 窗口片段、控件名、要写的字全部直接给：这一轮要验的是"会不会调、参数填不填得对"，
        // 不是"能不能自己从控件树里找到编辑区"（那是 read_ui_tree 的事，另有用例）。
        await real.say(
          "我桌面上开着一个记事本窗口，标题里含「" + pad.needle + "」。" +
            "请用 set_ui_value 工具把「" + TEXT + "」写进它的编辑区：" +
            "window 参数填「" + pad.needle + "」，name 参数填「" + pad.doc + "」，value 参数填这句话本身。" +
            "直接调用工具：不要先读界面，不要解释过程，写完只回一句话。",
        );
        const approvals = await driveTurn(real.win, WRITE_BUDGET);
        const all = await logTurn(real.win, 1, turnAt);
        console.log("[cu-forms] 回合 1 结束 " + (Date.now() - turnAt) + "ms，审批 " + approvals + " 次");

        // —— 证据 ①：审批卡真的弹了，我们真的点了「允许这一次」
        expect(approvals, "一路下来一张审批卡都没出现：set_ui_value 的执行没有经过用户同意").toBeGreaterThan(0);

        // —— 证据 ②：工具卡落到「完成」——真执行了，不是被拒
        const wrote = all.filter((card) => card.name === "set_ui_value");
        expect(wrote.length, "模型没调 set_ui_value，它调的是：" + cardSummary(all)).toBeGreaterThan(0);
        expect(wrote.map((card) => card.status), "set_ui_value 的工具卡没落到「完成」：" + cardSummary(all)).toContain("完成");

        // —— 证据 ③：回合正常收尾（没有错误条、流式光标收回）
        await expect(real.win.locator("[data-testid=error-bar]")).toHaveCount(0);
        await expect(real.win.locator(".caret")).toHaveCount(0, { timeout: 10_000 });
        await expect(real.win.locator("[data-testid=stop]")).toHaveCount(0);

        // —— 证据 ④：用 UIA **独立**读回编辑区里的字。这条不靠模型的措辞
        const back = await runProbe(readDocScript(pad.hwnd));
        console.log("[cu-forms] UIA 读回 ok=" + back.ok + " via=" + (back.via ?? "-") + " 值＝「" + (back.value ?? "").slice(0, 120) + "」");
        expect(back.ok, "读不到记事本编辑区的内容（连读三次都空手）。" + diag(back)).toBe(true);
        expect(
          back.value ?? "",
          "记事本编辑区里没有「" + MUST_CONTAIN + "」，读到的是：\n---\n" + (back.value ?? "") + "\n---\n——set_ui_value 没真的把字写进去",
        ).toContain(MUST_CONTAIN);

        // —— 证据 ⑤（只记录，不断言）：模型自己说了什么
        const said = await reply(real.win);
        console.log("[cu-forms] 模型回复节选：" + said.slice(0, 300));

        console.log(
          "[cu-forms] 汇总 用例=set_ui_value 审批=" + approvals + " 工具卡=[" + cardSummary(all) + "] 模型请求≈" + requests +
            " UIA读回=「" + (back.value ?? "").slice(0, 120) + "」(" + (back.via ?? "-") + ") 耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await real.close();
      }
    } finally {
      await closeNotepad(pad);
    }
  });

  test("真模型用 window_control 最小化再还原，UIA 读回窗口状态", async () => {
    const startedAt = Date.now();
    const pad = await openNotepad();
    try {
      const real = await openRealApp();
      try {
        // —— 回合一：最小化
        const minAt = Date.now();
        await real.say(
          "我桌面上开着一个记事本窗口，标题里含「" + pad.needle + "」。" +
            "请用 window_control 把它最小化：window 参数填「" + pad.needle + "」，action 填 minimize。" +
            "直接调用工具：不要先读界面，不要解释过程，只回一句话。",
        );
        const approvalsMin = await driveTurn(real.win, WINDOW_BUDGET);
        const afterMin = await logTurn(real.win, 1, minAt);
        console.log("[cu-forms] 回合 1（最小化）结束 " + (Date.now() - minAt) + "ms，审批 " + approvalsMin + " 次");

        expect(approvalsMin, "最小化没有经过审批卡：用户没机会拦下窗口操作").toBeGreaterThan(0);
        const minCards = afterMin.filter((card) => card.name === "window_control");
        expect(minCards.length, "模型没调 window_control，它调的是：" + cardSummary(afterMin)).toBeGreaterThan(0);
        expect(minCards.map((card) => card.status), "window_control 的工具卡没落到「完成」：" + cardSummary(afterMin)).toContain("完成");

        // —— 证据 ①：UIA 读回来的窗口状态是 Minimized
        const minimized = await runProbe(readStateScript(pad.hwnd));
        console.log(
          "[cu-forms] 最小化后 WindowVisualState ok=" + minimized.ok + " state=" + (minimized.state ?? "-") + " name=" + (minimized.name ?? "-"),
        );
        expect(minimized.ok, "读不到窗口状态（连读三次都空手）。" + diag(minimized)).toBe(true);
        expect(
          minimized.name,
          "窗口没有被最小化，WindowVisualState 是 " + (minimized.name ?? "?") + "（" + (minimized.state ?? "?") + "）",
        ).toBe("Minimized");

        // —— 回合二：还原
        const backAt = Date.now();
        await real.say(
          "请用 window_control 把刚才那个记事本窗口（标题里含「" + pad.needle + "」）还原：" +
            "window 参数填「" + pad.needle + "」，action 填 restore。直接调用工具：不要先读界面，不要解释过程，只回一句话。",
        );
        const approvalsBack = await driveTurn(real.win, WINDOW_BUDGET);
        const afterBack = await logTurn(real.win, 2, backAt);
        console.log("[cu-forms] 回合 2（还原）结束 " + (Date.now() - backAt) + "ms，审批 " + approvalsBack + " 次");

        expect(approvalsBack, "还原没有经过审批卡：用户没机会拦下窗口操作").toBeGreaterThan(0);
        const backCards = afterBack.filter((card) => card.name === "window_control");
        expect(backCards.map((card) => card.status), "还原那一张 window_control 没落到「完成」：" + cardSummary(afterBack)).toContain("完成");

        // —— 证据 ②：还原之后必须**不是** Minimized（Normal=0 / Maximized=1 都算还原，按 Win32 口径放宽）
        const restored = await runProbe(readStateScript(pad.hwnd));
        console.log(
          "[cu-forms] 还原后 WindowVisualState ok=" + restored.ok + " state=" + (restored.state ?? "-") + " name=" + (restored.name ?? "-"),
        );
        expect(restored.ok, "读不到窗口状态（连读三次都空手）。" + diag(restored)).toBe(true);
        expect(
          ["Normal", "Maximized"],
          "窗口还是 " + (restored.name ?? "?") + "（" + (restored.state ?? "?") + "），没有还原",
        ).toContain(restored.name);

        // —— 回合边界：没有错误条、流式光标已收回
        await expect(real.win.locator("[data-testid=error-bar]")).toHaveCount(0);
        await expect(real.win.locator(".caret")).toHaveCount(0, { timeout: 10_000 });
        await expect(real.win.locator("[data-testid=stop]")).toHaveCount(0);

        const said = await reply(real.win);
        console.log("[cu-forms] 模型回复节选：" + said.slice(0, 300));

        console.log(
          "[cu-forms] 汇总 用例=window_control 审批=" + (approvalsMin + approvalsBack) + " 工具卡=[" + cardSummary(afterBack) +
            "] 模型请求≈" + requests + " UIA读回=最小化后 " + (minimized.name ?? "-") + "(" + (minimized.state ?? "-") + ")→还原后 " +
            (restored.name ?? "-") + "(" + (restored.state ?? "-") + ") 耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await real.close();
      }
    } finally {
      await closeNotepad(pad);
    }
  });
});
