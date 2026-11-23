import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** 跑一条 PowerShell 并等它结束（启动/关闭靶子应用用） */
function powershell(command: string): Promise<void> {
  return new Promise((done) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true }, () =>
      done(),
    );
  });
}

/** 跑一条 PowerShell，按退出码回答"是/否"。用来等一个应用真的起来。 */
function powershellCheck(command: string): Promise<boolean> {
  return new Promise((done) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true },
      (error) => done(error === null),
    );
  });
}

/**
 * 记事本是 Store 应用，冷启动 3 秒起步，机器忙的时候更久。
 * 固定 sleep 会让用例"这次绿下次红"——那是时钟问题，不是产品问题。
 */
async function waitForNotepad(): Promise<void> {
  await expect
    .poll(
      () =>
        powershellCheck(
          "if (Get-Process -Name Notepad -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*无标题*' }) { exit 0 } else { exit 1 }",
        ),
      { timeout: 40_000, intervals: [1000] },
    )
    .toBe(true);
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
  await powershell("Start-Process calc; Start-Sleep -Milliseconds 3500");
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
  await powershell("Start-Process notepad");
  await waitForNotepad();
  const gateway = await startGateway([
    {
      name: "set_ui_value",
      args: { window: "无标题", name: "文本编辑器", value: "这行字是 HiBot 填进去的" },
    },
  ]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      await say(win, "在记事本里写上「这行字是 HiBot 填进去的」");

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
    // 只关我们自己开的那个：用户的记事本标题是他的文件名，不带"无标题"
    await powershell(
      "Get-Process -Name Notepad -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*无标题*' } | Stop-Process -Force",
    );
    cleanup(home);
  }
});
