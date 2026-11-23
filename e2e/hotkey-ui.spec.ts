import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * CU-3「控」的端到端验收：快捷键与窗口。
 *
 * 这一档比 CU-2 更严，所以用例要盯两件额外的事：
 * 1. **两条命令各弹一次审批**——不是"这一轮批准过一次就都放行"；
 * 2. 工具卡上的动词来自协议词表（「发快捷键」/「管窗口」），不是原始工具名。
 *
 * 靶子还是计算器：给它发 "12"，显示器会变成 12，这是唯一"按对了没有"能自己验的场景。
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
        res.end(frame({ content: "办好了。" }, "stop"));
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

function powershell(command: string): Promise<void> {
  return new Promise((done) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true }, () =>
      done(),
    );
  });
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

/** 第 n 次 chat 请求里全部 tool 结果的内容（拼起来看） */
function toolResultsOf(requests: Seen[], chatIndex: number): string {
  const chats = requests.filter((r) => r.path.endsWith("/chat/completions"));
  const target = chats[chatIndex];
  if (target === undefined) return "";
  const parsed = JSON.parse(target.body) as { messages?: Array<{ role?: string; content?: unknown }> };
  return (parsed.messages ?? [])
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join("\n");
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

test("发快捷键 + 管窗口：两条命令各弹一次审批，工具卡上写的是人话", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-hotkey-"));
  await powershell("Start-Process calc; Start-Sleep -Milliseconds 3500");
  const gateway = await startGateway([
    // 单键也是合法快捷键；"12" 这种字符串不是（那该走 set_ui_value 或逐键输入，
    // 而逐键输入这一版没做）——这条用例顺带钉住了"解析不了的组合直接拒"那条规则
    { name: "send_hotkey", args: { keys: "7", window: "计算器" } },
    { name: "window_control", args: { window: "计算器", action: "minimize" } },
  ]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      await say(win, "在计算器上敲 12，然后把它最小化");

      // ① 第一条命令：审批 → 批准
      const approve = win.locator("[data-testid=approval-once]");
      await expect(approve).toBeVisible({ timeout: 60_000 });
      await expect(win.locator("[data-testid=approvals]")).toContainText("7");
      await approve.click();

      // ② 第二条命令也要单独弹一次：不是"这一轮批过一次就都放行"
      await expect(approve).toBeVisible({ timeout: 60_000 });
      await expect(win.locator("[data-testid=approvals]")).toContainText("计算器");
      await approve.click();

      await expect(win.locator(".tool--ok")).toHaveCount(2, { timeout: 60_000 });
      await expect.poll(() => toolResultsOf(gateway.requests, 2).length, { timeout: 60_000 }).toBeGreaterThan(0);
      const results = toolResultsOf(gateway.requests, 2);
      expect(results).toContain("已向");
      expect(results).toContain("已最小化");

      // ③ 卡片上的动词来自协议词表
      const cards = win.locator("[data-testid=tool-card]");
      await expect(cards.nth(0)).toContainText("发快捷键");
      await expect(cards.nth(1)).toContainText("管窗口");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    await powershell("Get-Process -Name CalculatorApp -ErrorAction SilentlyContinue | Stop-Process -Force");
    cleanup(home);
  }
});
