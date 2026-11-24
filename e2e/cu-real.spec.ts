import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 真模型 + 计算机操作（Computer Use）的端到端验收。
 *
 * 之前六件套（list_windows / read_ui_tree / invoke_ui_element / set_ui_value /
 * send_hotkey / window_control）只用**脚本化模型**验过：脚本说调什么就调什么，
 * 参数是我们自己写死的。它证明不了两件事——真模型会不会主动去用这些工具，
 * 以及它会不会把「窗口标题 / 控件名」这两个参数填对。这条用例补的就是这一条。
 *
 * 靶子用计算器：点「七」「加」「八」「等于」之后显示器会变成 15，这是唯一能
 * **独立于模型措辞**验证"真的点到了"的信号。
 *
 * 和 e2e/real-gateway.spec.ts 一样，给齐三个环境变量才跑（要花钱、要等真模型）：
 *
 *   HIBOT_REAL_BASE_URL  例如 https://网关/v1
 *   HIBOT_REAL_API_KEY   密钥（只在环境变量里出现，一个字都不落盘）
 *   HIBOT_REAL_MODEL     例如 deepseek-v4.1-flash-1017
 *
 * ## 预算：最多 6 次模型请求
 *
 * 7+8 在计算器上要点四个键，也就是四次 invoke_ui_element，再加一次收尾回复——
 * 最少 5 次请求。所以提示词里直接把按钮名告诉模型（省掉 read_ui_tree 那一轮），
 * 并且提示词要求"直接调用工具，不要解释"（省掉寒暄那一轮）。
 *
 * 实测这一版模型每回合都是 6 次：4 次点键 + 1 次自己补的 read_ui_tree（确认结果）
 * + 1 次收尾。提示词拦不住它自己去看一眼，所以预算留到 6，不再是 5。
 * 兜底：审批数量超过 MAX_APPROVALS 直接 fail——每批一次至少一次请求。
 */

const BASE_URL = process.env.HIBOT_REAL_BASE_URL ?? "";
const API_KEY = process.env.HIBOT_REAL_API_KEY ?? "";
const MODEL = process.env.HIBOT_REAL_MODEL ?? "";
const CONFIGURED = BASE_URL !== "" && API_KEY !== "" && MODEL !== "";

/**
 * 真模型慢一个数量级：一轮带工具调用往往 20 秒往上，而这一回合要连着走
 * 四次工具调用、四次审批。4 分钟是实测留的余量。
 */
const TURN_TIMEOUT = 240_000;

/** 预算兜底：批准次数超过 5 就说明模型在瞎试（详见文件头）。实测稳定是 4。 */
const MAX_APPROVALS = 5;

/**
 * 三段 PowerShell 共用的开头。
 *
 * 只能走 -Command、且里面不许出现双引号——和 packages/tools 里那段读屏脚本是同一条
 * 约束（-File 会按 ANSI 读 .ps1，中文全乱；命令行转义会吃引号）。
 */
const PS_HEAD = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  // UIAutomationTypes 必须一起加载：TreeScope / PropertyCondition 定义在它里面。
  // 只 load UIAutomationClient 时，类型解析是**看运气**的——实测同一个脚本
  // 有时能跑、有时报「找不到类型 [System.Windows.Automation.TreeScope]」。
  // packages/tools 里那段读屏脚本两个都 load，就是这个原因。
  "Add-Type -AssemblyName UIAutomationClient",
  "Add-Type -AssemblyName UIAutomationTypes",
  "$AE=[System.Windows.Automation.AutomationElement]",
  "$TS=[System.Windows.Automation.TreeScope]",
].join("; ");

/**
 * 读计算器显示器上那几个字。
 *
 * 用 AutomationId 而不是控件名：显示器在中文系统里叫「显示为 15」、英文系统里叫
 * "Display is 15"，而 CalculatorResults 是计算器自己写死的，跨语言不变。
 *
 * 读不到时回 MISS + 当时的顶层窗口进程清单：这样"窗口真没了"和"这一次 UIA 空手"
 * 在报错里能分开，不用猜。
 */
const DISPLAY_SCRIPT = [
  PS_HEAD,
  "$res=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'CalculatorResults')",
  "$el=$AE::RootElement.FindFirst($TS::Descendants,$res)",
  "if ($el -eq $null) {",
  "  $procs=@()",
  "  try { foreach ($w in $AE::RootElement.FindAll($TS::Children,[System.Windows.Automation.Condition]::TrueCondition)) { try { $procs+=(Get-Process -Id $w.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName } catch {} } } catch {}",
  "  Write-Output ('MISS procs=' + (($procs | Sort-Object -Unique) -join ','))",
  "  exit 1",
  "}",
  "Write-Output ('OK ' + $el.Current.Name)",
].join("; ");

/**
 * 把计算器清回 0。
 *
 * 起实例之前不清干净的话，显示器上留着的旧数字会把 7+8 变成 77+8 之类——
 * 那时失败的是用例的初始化，跟模型没关系。清除按钮用 AutomationId 找
 * （clearButton），跨语言不变。
 */
const RESET_SCRIPT = [
  PS_HEAD,
  "$res=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'CalculatorResults')",
  "$el=$AE::RootElement.FindFirst($TS::Descendants,$res)",
  "if ($el -eq $null) { Write-Output 'NOWINDOW'; exit 1 }",
  "$cbtn=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'clearButton')",
  "$btn=$AE::RootElement.FindFirst($TS::Descendants,$cbtn)",
  "if ($btn -eq $null) { Write-Output 'NOBUTTON'; exit 2 }",
  "$btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()",
  "Start-Sleep -Milliseconds 300",
  "$after=$AE::RootElement.FindFirst($TS::Descendants,$res)",
  "Write-Output ('CLEARED ' + $(if ($after -eq $null) { 'GONE' } else { $after.Current.Name }))",
].join("; ");

interface RealApp {
  app: ElectronApplication;
  win: Page;
  home: string;
  api: { get(path: string): Promise<Response>; put(path: string, body: unknown): Promise<Response> };
  say(text: string): Promise<void>;
  close(): Promise<void>;
}

interface ShellResult {
  ok: boolean;
  out: string;
  /** PowerShell 自己的报错：读失败和"窗口不在"是两件事，别混成一句 */
  err: string;
}

/** 跑一条 PowerShell 并等它结束（起停靶子应用、读显示器用）。 */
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

/**
 * 计算器显示器上的当前文字。
 *
 * 给几次重读的机会：整棵树 FindFirst 是有可能空手的，而"这一次没读到"不该
 * 判成"工具没点对"。失败信息里带上 MISS + 当时的顶层窗口进程清单，好把
 * "窗口真没了"和"这次没读到"分开。
 *
 * 曾经踩过的坑记在这里：读屏失败一度全被当成"窗口不见了"，真相是 PowerShell
 * 那段脚本少 load 了 UIAutomationTypes，报的是「找不到类型 [TreeScope]」——
 * 错误在 stderr 里，而当时只看了退出码。所以下面把 stderr 也一起返回。
 */
async function calculatorDisplay(attempts = 4): Promise<ShellResult> {
  let result = await powershell(DISPLAY_SCRIPT);
  for (let i = 1; i < attempts && !result.ok; i += 1) {
    await new Promise((done) => setTimeout(done, 1500));
    result = await powershell(DISPLAY_SCRIPT);
  }
  return result;
}

/**
 * 起计算器、等窗口挂出来、把显示器清回 0。
 *
 * 不 kill 已在跑的计算器：calc 是单实例，杀掉再重启要多等一次 Store 应用冷启动，
 * 还会把用户自己开着的那个一起关掉。改成"点一次激活 + 清屏归零"——
 * 起不来就再点一次（单实例，不会多出第二个窗口），拿到窗口之后按 clearButton 清 0。
 */
async function openCalculator(): Promise<void> {
  const startedAt = Date.now();
  await powershell("Start-Process calc");
  let found: ShellResult = { ok: false, out: "", err: "" };
  const deadline = Date.now() + 60_000;
  let relaunches = 0;
  while (Date.now() < deadline) {
    found = await calculatorDisplay(1);
    if (found.ok) break;
    // 8 秒还没挂出来就再点一次激活：UWP 冷启动偶发停在"正在启动"
    if (Date.now() - startedAt > 8_000 && relaunches < 2) {
      relaunches += 1;
      await powershell("Start-Process calc");
    }
    await new Promise((done) => setTimeout(done, 700));
  }
  expect(found.ok, "计算器窗口没出现。最后一次读屏：" + found.out + " / " + found.err).toBe(true);
  console.log("[cu-real] 计算器窗口就绪 " + (Date.now() - startedAt) + "ms，显示器＝" + found.out);

  // 起始值必须是 0，否则 7+8 会算成别的（旧数字在按 七 时会连成一串）
  const reset = await powershell(RESET_SCRIPT);
  const clean = reset.out.endsWith(" 0");
  expect(clean, "计算器没清成 0：" + reset.out + " / " + reset.err).toBe(true);
  console.log("[cu-real] 计算器清屏完成 " + (Date.now() - startedAt) + "ms");
}

async function closeCalculator(): Promise<void> {
  await powershell("Get-Process -Name CalculatorApp -ErrorAction SilentlyContinue | Stop-Process -Force");
}

async function openRealApp(): Promise<RealApp> {
  const startedAt = Date.now();
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-"));

  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 本机的 HTTP(S)_PROXY 指向一个早就关掉的端口，NODE_USE_ENV_PROXY=1 会让 Node 的
  // fetch 真的去走它——真网关必须直连（和 real-gateway.spec.ts 同一个坑）。
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"]) {
    delete env[key];
  }

  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 首启向导盖在主界面上，会把审批卡的点击吃掉。必须**等它挂载出来**再点：
    // 「先 count() 再判断」会抢在它出现之前读到 0，于是断言通过、后面每一次点击都被它吃掉。
    const onboarding = win.locator("[data-testid=onboarding]");
    await expect(onboarding).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").first().click();
    await expect(onboarding).toHaveCount(0, { timeout: 10_000 });

    const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    const headers = { authorization: "Bearer " + bridge.token, "content-type": "application/json" };
    const api = {
      get: (path: string): Promise<Response> => fetch(bridge.origin + path, { headers }),
      put: (path: string, body: unknown): Promise<Response> =>
        fetch(bridge.origin + path, { method: "PUT", headers, body: JSON.stringify(body) }),
    };

    // 配网关走用户真会走的那条接口（安全存储加密落盘、宿主代拉），不是测试专用注入口
    const saved = await api.put("/v1/settings/model", { baseURL: BASE_URL, model: MODEL, apiKey: API_KEY });
    expect(saved.status, "配置网关失败：" + (await saved.text())).toBe(200);
    console.log("[cu-real] 应用启动 + 跳过向导 + 配网关 " + (Date.now() - startedAt) + "ms");

    return {
      app,
      win,
      home,
      api,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上刚退出时句柄可能没放完：临时目录残留不该让用例失败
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
 * 为什么以「停止」按钮作为回合终点：宿主那条 POST /messages 是**一整回合**结束才返回的
 * （工具循环、审批等待都在里面），而渲染器是 sending 时才画这个按钮。
 * 靠"回复非空"判断会被中途那半句话骗过去。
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
        throw new Error("模型调工具超过 " + MAX_APPROVALS + " 次，超出这条用例的请求预算");
      }
      // 卡片上写着"要动哪个控件"——那句就是用户核对的东西，记下来当证据
      const text = (await card.innerText().catch(() => "")).replace(/\s+/gu, " ").trim();
      console.log("[cu-real] 审批 #" + approvals + "（+" + (Date.now() - t0) + "ms）卡片＝" + text.slice(0, 120));
      await approve.first().click();
      // 点完等一拍：下一张卡（或者回合结束）不会同一帧出现
      await win.waitForTimeout(300);
      continue;
    }
    if ((await stop.count()) === 0) return approvals;
    await win.waitForTimeout(200);
  }
}

test.describe("真模型 + 计算机操作", () => {
  /**
   * 允许重试一次，理由是一条**已知的环境抖动**，不是它的断言松：
   * 计算器是 UWP 应用，机器忙（并行跑 E2E、模型在流）时会被系统挂起/回收，
   * 于是出现「四个键都点成功了、模型也答对了，但最后去读显示器时 CalculatorApp
   * 已经不在了」——失败信息里的 `MISS procs=…` 一眼能看出来。
   * Playwright 会把这种运行报成 flaky（不是 pass），所以它没有被藏起来。
   */
  test.describe.configure({ retries: 1 });
  test.skip(
    !CONFIGURED,
    "没有 HIBOT_REAL_BASE_URL / HIBOT_REAL_API_KEY / HIBOT_REAL_MODEL，跳过真模型计算机操作用例",
  );
  test.setTimeout(TURN_TIMEOUT + 120_000);

  test("真模型自己点计算器，算出 7+8=15", async () => {
    const startedAt = Date.now();
    await openCalculator();
    const real = await openRealApp();

    try {
      const sayAt = Date.now();
      // 按钮名直接给：这一轮要验的是"会不会调、参数填不填得对"，
      // 不是"能不能自己从控件树里找到按钮"（那是 read_ui_tree 的事，另有用例）。
      await real.say(
        "我的电脑上有一个计算器窗口。请用 invoke_ui_element 工具在它上面依次点「七」「加」「八」「等于」四个按钮" +
          "（window 参数填「计算器」，name 参数填按钮名），算出 7+8，然后告诉我结果。" +
          "按钮名我已经给你了，直接调用工具，不要先读界面，也不要解释过程。",
      );

      const approvals = await driveTurn(real.win, TURN_TIMEOUT);
      console.log("[cu-real] 回合结束 " + (Date.now() - sayAt) + "ms，批准 " + approvals + " 次");

      // —— 证据 ①：审批卡真的弹了，我们真的点了「允许这一次」
      expect(approvals, "一路下来一张审批卡都没出现：CU 工具的执行没有经过用户同意").toBeGreaterThan(0);

      // —— 证据 ②：工具卡落到「完成」——真执行了，不是被拒
      const cards = real.win.locator("[data-testid=tool-card]");
      const cardCount = await cards.count();
      const cardTexts = (await cards.allInnerTexts()).map((t) => t.replace(/\s+/gu, " ").trim());
      const statuses = await real.win.locator("[data-testid=tool-card] .tool__status").allTextContents();
      console.log("[cu-real] 工具卡 ×" + cardCount + "：" + cardTexts.join(" | "));
      expect(cardCount, "模型一次工具都没调").toBeGreaterThan(0);
      expect(statuses, "工具卡没落到「完成」：" + JSON.stringify(statuses)).toContain("完成");

      // —— 证据 ③：回合正常收尾（没有错误条、流式光标收回）
      await expect(real.win.locator("[data-testid=error-bar]")).toHaveCount(0);
      await expect(real.win.locator(".caret")).toHaveCount(0, { timeout: 10_000 });
      await expect(real.win.locator("[data-testid=stop]")).toHaveCount(0);

      // —— 证据 ④：计算器**自己**显示 15。这条不靠模型的措辞，是独立验证
      const display = await calculatorDisplay();
      console.log("[cu-real] 计算器显示器＝「" + display.out + "」 err=" + display.err);
      expect(
        display.ok,
        "读不到计算器显示器（连读四次都空手）。最后一次：" + display.out + " / " + display.err,
      ).toBe(true);
      expect(
        display.out,
        "计算器显示器上不是 15，是「" + display.out + "」——工具调用没真的点对",
      ).toContain("15");

      // —— 证据 ⑤：模型最终回复里提到了结果（可能是中文"十五"，也可能是 15）
      const reply = (await real.win.locator("[data-testid=bot-text]").allTextContents()).join("\n").trim();
      expect(reply, "模型的回复是空的").not.toBe("");
      expect(reply, "模型的回复里没有提到 15（十五）。它完整说的是：\n---\n" + reply + "\n---").toMatch(
        /15|十五/u,
      );

      console.log("[cu-real] 全链路 OK，总耗时 " + (Date.now() - startedAt) + "ms，模型=" + MODEL);
      console.log("[cu-real] 模型回复节选：" + reply.slice(0, 300));
    } finally {
      await real.close();
      await closeCalculator();
    }
  });
});
