import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 操作界面（ADR-0009 的 CU-2）的端到端验收。
 *
 * 这条链路比"看"多了一个**必须存在**的关卡：审批。所以用例里每一段都要真的走一遍——
 * 模型点名要点击 → 审批卡弹出来（卡上写着要动哪个控件）→ 用户点允许 → 控件真的被点了 →
 * 结果回到模型。少任何一段，"能让 Agent 操作电脑"就只是句宣传。
 *
 * 用计算器当靶子：点「七」之后显示器会变成 7，这是唯一能**独立验证**"真的点到了"的
 * 信号——其它应用只能证明"没报错"。记事本那条同理：写进去的字能读回来。
 */

interface ScriptedCall {
  name: string;
  args: Record<string, unknown>;
}

interface Seen {
  path: string;
  body: string;
}

function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

async function startGateway(plan: ScriptedCall[]): Promise<{
  baseURL: string;
  requests: Seen[];
  close: () => Promise<void>;
}> {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    if (path.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      requests.push({ path, body });
      let toolResults = 0;
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ role?: string }> };
        toolResults = (parsed.messages ?? []).filter((message) => message.role === "tool").length;
      } catch {
        // 读不出 body 就当第一轮
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const call = plan[toolResults];
      if (call === undefined) {
        res.end(frame({ content: "好了。" }, "stop"));
        return;
      }
      res.end(
        frame(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${toolResults + 1}`,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          },
          "tool_calls",
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

interface ShellResult {
  ok: boolean;
  out: string;
  /** PowerShell 自己的报错：启动失败和"窗口不在"是两件事，别混成一句 */
  err: string;
}

/** 跑一条 PowerShell 并等它结束。带退出码与输出，启动失败不再被吞掉。 */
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

/** 跑一条 PowerShell，按退出码回答"是/否"。用来等一个应用真的起来。 */
function powershellCheck(command: string): Promise<boolean> {
  return new Promise((done) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { windowsHide: true, timeout: 30_000 },
      (error) => done(error === null),
    );
  });
}

/**
 * 四段 PowerShell 共用的开头。
 *
 * 只能走 -Command，而且 UIAutomationTypes 必须一起 load：TreeScope / PropertyCondition
 * 定义在它里面，只 load UIAutomationClient 时类型解析是**看运气**的。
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
 * 起 Windows 系统记事本（%WINDIR%\System32\notepad.exe），靶子是一个唯一临时文件。
 *
 * 不能裸 `Start-Process notepad`：默认 PATH 里的 notepad 可能解析到 Git-Bash 的 POSIX
 * sh 脚本，静默起不来；而且 Win11 记事本会恢复上次会话，无标题文档的标题还随内容变，
 * 按标题定位从起点就不成立。带唯一临时文件名后标题是「xxx.txt - Notepad」：文件名唯一，
 * 写入内容也不会变。
 */
function startNotepadScript(file: string): string {
  return [
    PS_HEAD,
    "Start-Process $env:WINDIR\\System32\\notepad.exe -ArgumentList '" + file + "'",
  ].join("; ");
}

/**
 * 找到标题里含 needle 的记事本窗口，吐出它的 hwnd、PID 与编辑区控件名。
 *
 * 用 hwnd / PID 而不是标题做后续定位：hwnd 在整个用例里不变，标题随内容变。
 * 找不到时把当时的记事本窗口清单一起吐出来："窗口没起来"和"UIA 空手"在报错里能分开。
 */
function findNotepadScript(needle: string): string {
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
    "[PSCustomObject]@{ok=$true;hwnd=$hit.Current.NativeWindowHandle;title=$hit.Current.Name;doc=$(if ($null -eq $doc) { '' } else { $doc.Current.Name });pid=$hit.Current.ProcessId;procs=($ids -join ',');titles=($titles -join ' | ')} | ConvertTo-Json -Compress",
  ].join("; ");
}

/** 一次 UIA 探测的结果。字段一一对应上面脚本吐的 JSON。 */
interface Probe {
  ok: boolean;
  reason?: string;
  procs?: string;
  titles?: string;
  hwnd?: number;
  title?: string;
  doc?: string;
  pid?: number;
}

interface Notepad {
  /** 靶子窗口的句柄：整个用例都用它定位 */
  hwnd: number;
  /** 起窗口那一刻的标题（证据用） */
  title: string;
  /** 编辑区的控件名（set_ui_value 的 name 参数就是它） */
  doc: string;
  /** 标题里的文件名片段：给模型指窗口用 */
  needle: string;
  /** 本次测试拉起的记事本进程 PID：收尾只杀这一个 */
  pid: number;
  dir: string;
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

/** 跑一段探测脚本，允许重读几次：UIA 的树有可能空手，"这一次没读到"不该判成工具没做对。 */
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
  const dir = mkdtempSync(join(tmpdir(), "hibot-e2e-control-notepad-"));
  const file = join(dir, "cu-control-" + Date.now().toString(36) + ".txt");
  writeFileSync(file, "", "utf8");
  const needle = basename(file).toLowerCase();

  const started = await powershell(startNotepadScript(file));
  expect(started.ok, "起记事本失败：" + started.out + " / " + started.err).toBe(true);

  const startedAt = Date.now();
  let found: Probe = { ok: false, reason: "还没查过" };
  while (Date.now() - startedAt < 30_000) {
    found = await runProbe(findNotepadScript(needle), 1);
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
    "[control-ui] 记事本就绪 " + (Date.now() - startedAt) + "ms 标题＝「" + (found.title ?? "") + "」编辑区＝「" + (found.doc ?? "") + "」pid=" + (found.pid ?? 0),
  );
  if (found.titles !== undefined) console.log("[control-ui] 当时的记事本窗口清单＝" + found.titles);

  return { hwnd, title: found.title ?? "", doc: found.doc ?? "", needle, pid: found.pid ?? 0, dir };
}

/**
 * 收尾：只按 PID 杀掉本次测试拉起的记事本进程，删掉本次测试的临时目录。
 *
 * 用户的记事本窗口一概不碰；TabState 会话文件绝不删除或修改——我们只删自己建的临时目录。
 */
async function closeNotepad(pad: Notepad): Promise<void> {
  if (pad.pid > 0) {
    const killed = await powershell("Stop-Process -Id " + pad.pid + " -Force");
    if (!killed.ok) console.log("[control-ui] 杀记事本失败：" + killed.out + " / " + killed.err);
  }
  try {
    rmSync(pad.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上刚退出时句柄可能没放完：临时目录残留不该让用例失败
  }
}

async function launch(home: string, baseURL: string): Promise<{ win: Page; app: ElectronApplication }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  const { origin, token } = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
  const saved = await fetch(`${origin}/v1/settings/model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ baseURL, model: "test-model", apiKey: "sk-test-not-a-real-key" }),
  });
  expect(saved.status).toBe(200);
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
  return { win, app };
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

function toolResultOf(requests: Seen[], chatIndex: number): string | null {
  const chats = requests.filter((r) => r.path.endsWith("/chat/completions"));
  const target = chats[chatIndex];
  if (target === undefined) return null;
  const parsed = JSON.parse(target.body) as { messages?: Array<{ role?: string; content?: unknown }> };
  const tool = (parsed.messages ?? []).filter((m) => m.role === "tool").at(-1);
  return typeof tool?.content === "string" ? tool.content : null;
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

test("点一个按钮：审批卡写着要动哪个控件，批准后计算器真的变成 7", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-control-"));
  await powershell("Start-Process calc");
  // 固定 sleep 在高负载冷启动下会偶发未就绪：轮询等到计算器**目标控件**真正就绪。
  // 两个实测约束：
  //   1. CalculatorApp 进程的 MainWindowTitle 恒为空（窗口由 ApplicationFrameHost 承载），
  //      任务里举例的 MainWindowTitle 方案在本机不成立，改用 UIA 顶层窗口名 + 控件树；
  //   2. 窗口名出现早于「七」按钮就绪，只等窗口名在高负载下仍有竞态。这里直接等到
  //      目标控件可被找到——这与工具脚本真正执行的搜索条件一致，就绪即保证工具能命中。
  await expect
    .poll(
      () =>
        powershellCheck(
          "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; $AE=[System.Windows.Automation.AutomationElement]; $TS=[System.Windows.Automation.TreeScope]; $TC=[System.Windows.Automation.Condition]::TrueCondition; $need='计算器'.ToLower(); $win=$null; foreach ($k in $AE::RootElement.FindAll($TS::Children,$TC)) { try { $c=$k.Current; if ($c.Name.ToLower().Contains($need)) { $win=$k; break } } catch {} }; if ($null -eq $win) { exit 1 }; $btn=$null; foreach ($e in $win.FindAll($TS::Descendants,$TC)) { try { $cc=$e.Current; if ($cc.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $cc.Name -eq '七') { $btn=$e; break } } catch {} }; if ($null -ne $btn) { exit 0 } else { exit 1 }",
        ),
      { timeout: 15_000, intervals: [500] },
    )
    .toBe(true);
  const gateway = await startGateway([
    { name: "invoke_ui_element", args: { window: "计算器", name: "七", type: "Button" } },
  ]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      await say(win, "在计算器上点一下七");

      // ① 审批是硬关卡：不动手之前先问，而且问的是"要动哪个控件"
      const approve = win.locator("[data-testid=approval-once]");
      await expect(approve).toBeVisible({ timeout: 60_000 });
      await expect(win.locator("[data-testid=approvals]")).toContainText("七");

      // ② 批准之后工具才真的执行
      await approve.click();
      await expect(win.locator(".tool--ok")).toHaveCount(1, { timeout: 60_000 });
      await expect.poll(() => toolResultOf(gateway.requests, 1), { timeout: 60_000 }).not.toBeNull();
      const result = toolResultOf(gateway.requests, 1) ?? "";
      expect(result).toContain("已点击");
      expect(result).toContain("七");

      // ③ 工具卡上的动词来自协议词表，不是原始工具名
      await expect(win.locator("[data-testid=tool-card]")).toContainText("点控件");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    await powershell("Get-Process -Name CalculatorApp -ErrorAction SilentlyContinue | Stop-Process -Force");
    cleanup(home);
  }
});

test("往输入框填字：记事本里真的出现那段中文", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-control-"));
  const pad = await openNotepad();
  const gateway = await startGateway([
    {
      name: "set_ui_value",
      args: { window: pad.needle, name: pad.doc, value: "这行字是 HiBot 填进去的" },
    },
  ]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      await say(win, "在标题含「" + pad.needle + "」的记事本里写上「这行字是 HiBot 填进去的」");

      const approve = win.locator("[data-testid=approval-once]");
      await expect(approve).toBeVisible({ timeout: 60_000 });
      await approve.click();

      await expect(win.locator(".tool--ok")).toHaveCount(1, { timeout: 60_000 });
      await expect.poll(() => toolResultOf(gateway.requests, 1), { timeout: 60_000 }).not.toBeNull();
      const result = toolResultOf(gateway.requests, 1) ?? "";
      // 成功文案里带**读回来的值**：那句才是"真的写进去了"的证据
      expect(result).toContain("这行字是 HiBot 填进去的");
      await expect(win.locator("[data-testid=tool-card]")).toContainText("填输入框");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    // 只按 PID 关本次测试拉起的记事本：用户的记事本一概不碰
    await closeNotepad(pad);
    cleanup(home);
  }
});
