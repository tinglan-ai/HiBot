import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 「看」屏幕（ADR-0009 的 CU-1）的端到端验收。
 *
 * 要证明的是三件用户能感觉到的事：
 * 1. 说「看看屏幕上」时，这两个工具**真的被投喂给了模型**——按需投喂是按关键词选组的，
 *    漏了这条，工具写得再好模型也看不见它，用户只会觉得"它明明在这台电脑上却看不见"；
 * 2. 模型点名要 `list_windows` 时，宿主真的起了 PowerShell 去读 UIA 树，控件真的回到了模型；
 * 3. 读不到的时候回的是人话（「没有标题包含……」），不是一句听不懂的报错。
 *
 * 只读就只读：这两个工具的 minTier 是 readonly，链路上不该出现审批卡——用户没做任何
 * 有后果的事，弹一张卡只会训练他闭眼点允许。
 */

interface Seen {
  path: string;
  body: string;
}

interface ScriptedCall {
  name: string;
  args: Record<string, unknown>;
}

function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

/**
 * 假网关：按"请求里已经有几个 tool 结果"往下走计划表。
 *
 * 不用 HIBOT_MOCK_SCRIPT：内置脚本只在第一次请求里发起一个调用，而这里要分辨
 * "模型拿到了什么"，只有把请求体留下来才看得到。
 */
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
        res.end(frame({ content: "看完了。" }, "stop"));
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
  // 渲染器在挂载时读"模型配了没有"，填完网关要重新加载，否则启动向导还盖着对话区
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
  return { win, app };
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

/** 第 n 次 chat 请求里 role=tool 的那条内容：模型真正拿到的就是它 */
function toolResultOf(requests: Seen[], chatIndex: number): string | null {
  const chats = requests.filter((r) => r.path.endsWith("/chat/completions"));
  const target = chats[chatIndex];
  if (target === undefined) return null;
  const parsed = JSON.parse(target.body) as { messages?: Array<{ role?: string; content?: unknown }> };
  const tool = (parsed.messages ?? []).filter((m) => m.role === "tool").at(-1);
  return typeof tool?.content === "string" ? tool.content : null;
}

function toolNamesOf(requests: Seen[]): string[] {
  const first = requests.find((r) => r.path.endsWith("/chat/completions"));
  if (first === undefined) return [];
  const parsed = JSON.parse(first.body) as { tools?: Array<{ function?: { name?: string } }> };
  return (parsed.tools ?? []).map((t) => t.function?.name ?? "");
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

test("说「看看屏幕上」就会把看屏幕的工具投喂给模型，而且真的读到了窗口", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-screen-"));
  const gateway = await startGateway([{ name: "list_windows", args: {} }]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      await say(win, "看看我屏幕上现在开着哪些窗口");

      // ① 按需投喂：这句话命中了屏幕意图，两个只读工具都在工具表里
      await expect(win.locator("[data-testid=tool-card]")).toContainText("看窗口", { timeout: 60_000 });
      const names = toolNamesOf(gateway.requests);
      expect(names).toContain("list_windows");
      expect(names).toContain("read_ui_tree");

      // ② 宿主真的执行了：模型收到的 tool 结果里有窗口（pid）或者一句"没有可见窗口"。
      //    工具卡出现只代表"模型要它做"，真正读一次 UIA 树要半秒多，所以要等第二轮请求。
      await expect.poll(() => toolResultOf(gateway.requests, 1), { timeout: 60_000 }).not.toBeNull();
      const result = toolResultOf(gateway.requests, 1) ?? "";
      expect(result).not.toContain("读屏幕失败了");
      expect(result).toMatch(/pid \d+|没有可见的窗口/);

      // ③ 工具真的跑成功了（不是"调用后报错但界面没显示"）
      await expect(win.locator(".tool--ok")).toHaveCount(1, { timeout: 60_000 });
      // ④ 只读就该只读：审批卡上的「允许」按钮一个都不该出现。
      //    判据用 approval-once 而不是一个不存在的 testid——写成不存在的 testid 时
      //    这条断言永远是绿的，等于什么都没验。
      await expect(win.locator("[data-testid=approval-once]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});

test("读一个不存在的窗口：回的是人话，不是一句听不懂的报错", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-screen-"));
  const gateway = await startGateway([
    { name: "read_ui_tree", args: { window: "这个窗口名肯定不存在-hibot-e2e" } },
  ]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      await say(win, "读一下那个界面里有哪些按钮");

      await expect(win.locator("[data-testid=tool-card]")).toContainText("读界面", { timeout: 60_000 });
      await expect.poll(() => toolResultOf(gateway.requests, 1), { timeout: 60_000 }).not.toBeNull();
      const result = toolResultOf(gateway.requests, 1) ?? "";
      // 说清"没找到"以及下一步该干什么，模型才接得下去
      expect(result).toContain("没有标题包含");
      expect(result).toContain("list_windows");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});
