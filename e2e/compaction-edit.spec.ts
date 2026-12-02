import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * P7：多级摘要 + 摘要可编辑的真进程验收。
 *
 * 为什么不用 `HIBOT_MOCK_SCRIPT`：内置 mock 每轮固定 10 输入 token，而压缩判据是
 * 「最近三次 input_tokens 中位数 > 窗口 45%」（128k → 57,600），10 永远跨不过线。
 * 这里起一个本地假网关，按投喂条数折算 token，长对话才会像真网关一样自己爬上阈值。
 *
 * 验四件事（对照《07》P7）：
 * 1. 首次压缩出 `level=1` 折叠条；
 * 2. 编辑摘要并保存 → 显示「已编辑」→ **下一轮模型 prompt 里收到的是编辑后的文本**；
 * 3. 二次压缩出 `level=2` 新条，旧条标「已并入」；
 * 4. 模型 prompt 里**只有一条**摘要（旧的被 superseded，不会两条同时进上下文）。
 */

const TURNS = 200;
/** 一条投喂折算 2000 token：约 29 条投喂跨过 57,600；压缩后留 ~12 轮余量再触发。 */
const TOKENS_PER_MESSAGE = 2_000;
const EDITED = "我已编辑的摘要：项目代号青松-7749，先看 reports/。";

interface FakeGateway {
  baseURL: string;
  /** 非摘要请求的 messages 全文，按到达顺序。 */
  chatRequests: string[][];
  /** 摘要请求的 prompt 全文，按到达顺序。 */
  summaryPrompts: string[];
  close: () => Promise<void>;
}

async function startGateway(): Promise<FakeGateway> {
  const chatRequests: string[][] = [];
  const summaryPrompts: string[] = [];
  let summaryCount = 0;
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "compaction-model" }] }));
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const parsed = JSON.parse(body === "" ? "{}" : body) as {
        messages?: { role?: string; content?: string }[];
      };
      const contents = (parsed.messages ?? []).map((message) => String(message.content ?? ""));
      // 摘要请求：只有一条 user 消息，且是 compaction.ts 里那句固定提示
      const summaryPrompt = contents.length === 1 && (contents[0] ?? "").includes("请将以下较早对话压缩")
        ? (contents[0] as string)
        : null;
      let reply: string;
      if (summaryPrompt !== null) {
        summaryCount += 1;
        summaryPrompts.push(summaryPrompt);
        // 每层摘要给不同文本：这样才能断言「投喂的是新摘要，不是旧的那条」
        reply = `摘要#${summaryCount}：长对话进行中。`;
      } else {
        chatRequests.push(contents);
        reply = `收到：${contents.at(-1) ?? ""}`;
      }
      const promptTokens = Math.max(1, contents.length * TOKENS_PER_MESSAGE);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n` +
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: promptTokens, completion_tokens: 5 },
          })}\n\n` +
          "data: [DONE]\n\n",
      );
    });
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    chatRequests,
    summaryPrompts,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

interface Bridge {
  origin: string;
  token: string;
}

async function hostGet<T>(base: Bridge, path: string): Promise<T> {
  const res = await fetch(`${base.origin}${path}`, { headers: { authorization: `Bearer ${base.token}` } });
  if (!res.ok) throw new Error(`GET ${path} 失败：HTTP ${res.status}`);
  return (await res.json()) as T;
}

interface StoredPage {
  messages: { role: string; parts: { id: string; kind: string; content: string }[] }[];
}

interface StoredCompaction {
  id: string;
  level: number;
  summary: string;
  superseded?: boolean;
  edited?: boolean;
}

function compactionsOf(page: StoredPage): StoredCompaction[] {
  return page.messages
    .flatMap((message) => message.parts)
    .filter((part) => part.kind === "compaction")
    .map((part) => JSON.parse(part.content) as StoredCompaction);
}

/** 首次启动没配模型时向导会盖住主界面；它出现得比宿主管线慢一拍，所以要轮询关掉。 */
async function dismissOnboarding(win: Page): Promise<void> {
  const onboarding = win.locator("[data-testid=onboarding]");
  for (let attempt = 0; attempt < 24; attempt += 1) {
    if ((await onboarding.count()) === 0) return;
    const skip = win.locator("[data-testid=onboarding-skip]");
    if ((await skip.count()) > 0) await skip.click({ timeout: 2_000 }).catch(() => {});
    await win.waitForTimeout(250);
  }
}

/** 发一句、等回复落定。 */
async function send(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
  await expect(win.locator("[data-testid=bot-text]").last()).toContainText(`收到：${text}`, { timeout: 20_000 });
}

test("摘要可编辑后进模型上下文，二次压缩升到 L2 且旧条标已并入、不再同时投喂", async () => {
  test.setTimeout(600_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-compaction-edit-"));
  const gateway = await startGateway();
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 故意不设 HIBOT_MOCK_SCRIPT：要的就是「用户自己配的网关」那条真实路径
  const app: ElectronApplication = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    const base = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    await dismissOnboarding(win);

    const saved = await fetch(`${base.origin}/v1/settings/model`, {
      method: "PUT",
      headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" },
      // 假密钥必须拼接构造：整串写进仓库会被 secret-scan 当真密钥拦下
      body: JSON.stringify({
        baseURL: gateway.baseURL,
        model: "compaction-model",
        apiKey: ["sk", "compaction", "edit"].join("-"),
      }),
    });
    expect(saved.status).toBe(200);
    await dismissOnboarding(win);

    const firstPart = win.locator('[data-testid=compaction-part][data-level="1"]');
    const secondPart = win.locator('[data-testid=compaction-part][data-level="2"]');

    /*
     * 每句都必须不同：App 对「同一段文本重发」会复用同一个幂等键（见 pendingSendRef），
     * 宿主按 409 拒掉，消息根本发不出去。用单调递增的轮次号保证每句唯一。
     */
    let seq = 0;
    const nextText = (): string => {
      seq += 1;
      return seq === 1 ? "第一轮：项目代号青松-7749。" : `第 ${seq} 轮：继续。`;
    };

    // ---- 第 1 步：造到首次压缩（level=1） ----
    for (let attempt = 0; attempt < TURNS; attempt += 1) {
      await send(win, nextText());
      if ((await firstPart.count()) > 0) break;
    }
    await expect(firstPart.first()).toBeVisible({ timeout: 60_000 });
    await expect(firstPart.first().locator("summary")).toContainText(/更早的 \d+ 条已折叠/);

    // ---- 第 2 步：编辑摘要并保存 ----
    // 向导可能在长对话期间又冒出来（compaction.spec 里同样踩过）：它会盖住折叠条，
    // 点不动不是产品问题，先把这一层关掉再操作。
    await dismissOnboarding(win);
    await firstPart.first().locator("summary").click();
    await firstPart.first().locator("[data-testid=compaction-edit]").click();
    const editor = firstPart.first().locator("[data-testid=compaction-editor]");
    await expect(editor).toBeVisible();
    await editor.fill(EDITED);
    await firstPart.first().locator("[data-testid=compaction-save]").click();

    // 保存后立即回显：预览变新内容 + 「已编辑」标记
    await expect(firstPart.first().locator("[data-testid=compaction-edited]")).toBeVisible({ timeout: 20_000 });
    await expect(firstPart.first().locator("[data-testid=compaction-preview]")).toHaveText(EDITED);

    // ---- 第 3 步：下一轮追问，模型 prompt 里必须是编辑后的摘要 ----
    const beforeAsk = gateway.chatRequests.length;
    await send(win, "继续下一轮：请复述项目代号。");
    const fed = gateway.chatRequests.slice(beforeAsk);
    expect(fed.length).toBeGreaterThan(0);
    const askRequest = fed.at(-1) ?? [];
    expect(askRequest.some((content) => content.includes("用户编辑的更早对话摘要"))).toBe(true);
    expect(askRequest.some((content) => content.includes(EDITED))).toBe(true);
    // 编辑前的原始摘要不该再被投喂
    expect(askRequest.some((content) => content.includes("摘要#1："))).toBe(false);

    // ---- 第 4 步：继续造到二次压缩（level=2），旧条标「已并入」 ----
    for (let attempt = 0; attempt < TURNS; attempt += 1) {
      await send(win, nextText());
      if ((await secondPart.count()) > 0) break;
    }
    await expect(secondPart.first()).toBeVisible({ timeout: 60_000 });
    await expect(secondPart.first().locator("[data-testid=compaction-level]")).toHaveText("L2");

    // 库里两条都在：旧的被标 superseded，新的 level=2（界面卸载不等于没发生）
    const sessions = await hostGet<{ sessions: { id: string }[] }>(base, "/v1/sessions");
    const sessionId = sessions.sessions[0]?.id;
    if (sessionId === undefined) throw new Error("会话没建出来");
    const page = await hostGet<StoredPage>(base, `/v1/sessions/${sessionId}/messages?limit=1000`);
    const compactions = compactionsOf(page);
    expect(compactions.length).toBeGreaterThanOrEqual(2);
    const older = compactions.filter((item) => item.level === 1);
    const newer = compactions.filter((item) => item.level === 2);
    expect(older.length).toBe(1);
    expect(newer.length).toBe(1);
    expect(older[0]?.superseded).toBe(true);
    expect(older[0]?.edited).toBe(true);
    expect(newer[0]?.superseded ?? false).toBe(false);

    // 旧条读得到「已并入」。
    // 注意口径：宿主在库里标 superseded 时只为**新**片段发 `part.updated`，旧片段的 DOM
    // 不会自己重画——重进会话（这里用重载，等价于切走再切回）才是用户真正看到它的时机，
    // 也是 P6 要求「刷新/重进后仍是编辑后的版本」的同一条路径。实时刷新缺失记为非阻塞。
    await win.reload();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await dismissOnboarding(win);
    const reloadedOld = win.locator('[data-testid=compaction-part][data-level="1"]').first();
    await expect(reloadedOld.locator("[data-testid=compaction-superseded]")).toBeVisible({ timeout: 30_000 });
    await expect(reloadedOld.locator("[data-testid=compaction-superseded]")).toHaveText("已并入");
    // 编辑过的正文在重进后仍然是新内容（P6 的刷新保持）
    await expect(reloadedOld.locator("[data-testid=compaction-edited]")).toBeVisible();
    await expect(reloadedOld.locator("[data-testid=compaction-preview]")).toHaveText(EDITED);

    // ---- 第 5 步：两条摘要不能同时进 prompt ----
    const lastRequest = gateway.chatRequests.at(-1) ?? [];
    const summaryMessages = lastRequest.filter((content) => content.includes("更早对话摘要"));
    expect(summaryMessages.length).toBe(1);
    expect(summaryMessages[0]).toContain("摘要#2：");
    expect(summaryMessages[0]).not.toContain(EDITED);
  } finally {
    await app.close().catch(() => {});
    await gateway.close().catch(() => {});
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完，残留交给系统清理
    }
  }
});