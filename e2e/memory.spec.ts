import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 长期记忆的端到端验收。
 *
 * 真正要证明的只有一件事：**它记得住，而且下次还记得**。
 * 所以这条用例跨两轮：第一轮让它记一条，第二轮在**新会话**里问"你记得什么"，
 * 断言系统提示里真的带着那条记忆——不是"数据库里有一行"，是"模型这次看得见它"。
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

/**
 * 假网关：第一轮按计划发工具调用，工具结果齐了就收尾；
 * 第二轮的请求体要被留下来——系统提示里有没有记忆，全靠翻它。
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
        res.end(frame({ content: "好。" }, "stop"));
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
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
  return { win, app };
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

function chatBodies(requests: Seen[]): string[] {
  return requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body);
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

test("记住一件事，换个新会话它还看得见", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-memory-"));
  const gateway = await startGateway([
    { name: "remember", args: { content: "我用的是 Windows，命令行习惯用 PowerShell", category: "fact", pinned: true } },
  ]);
  try {
    const { win, app } = await launch(home, gateway.baseURL);
    try {
      // ① 第一轮：让它记一条。写记忆不需要审批（只改它自己的文件）
      await say(win, "记住：我用的是 Windows，命令行习惯用 PowerShell");
      await expect(win.locator(".tool--ok")).toHaveCount(1, { timeout: 60_000 });
      await expect(win.locator("[data-testid=approval-once]")).toHaveCount(0);

      // ② 开一个新会话再问一句：新会话没有前面的对话历史，只能靠记忆
      await win.locator("[data-testid=composer]").fill("");
      await win.keyboard.press("Control+n");
      await say(win, "你还记得我用什么系统吗");

      // ③ 这一轮发出去的请求里，系统提示必须带着那条记忆
      await expect
        .poll(() => chatBodies(gateway.requests).filter((body) => body.includes("PowerShell")).length, {
          timeout: 60_000,
        })
        .toBeGreaterThan(0);
      const withMemory = chatBodies(gateway.requests).filter((body) => body.includes("【你记得这些】"));
      expect(withMemory.length).toBeGreaterThan(0);
      expect(withMemory.at(-1) ?? "").toContain("我用的是 Windows");

      // ④ 用户也看得见：顶栏的「记忆」面板里就是那条
      await win.locator("[data-testid=open-memory]").click();
      await expect(win.locator("[data-testid=memory-panel]")).toBeVisible({ timeout: 20_000 });
      await expect(win.locator("[data-testid=memory-entry]").first()).toContainText("PowerShell");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});
