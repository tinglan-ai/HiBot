import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * C2 上下文压缩的真进程验收（E7）。
 *
 * 这里必须用**用户自己配的网关**，不能用 \`HIBOT_MOCK_SCRIPT\`：内置 mock 每一轮固定回
 * 10 输入 token，而压缩的触发判据是「最近三次 input_tokens 中位数 > 窗口的 45%」
 * （128k 窗口 = 57,600）。10 永远不会跨线，用 mock 这条用例只能测到「没触发」。
 * 假网关按投喂条数折算输入 token，于是长对话会像真网关一样自己爬上 45%。
 *
 * 六步（对照《05-下一轮验收清单》E7）：
 * 1. 造 60 轮会话 → 2. 45% 附近出现折叠条 → 3. 后续回复仍连贯 → 4. 展开能看到原文
 * → 5. 第一轮说过的事仍在模型上下文里 → 6. 关掉开关不再折叠。
 *
 * 第 6 步只验「不再压缩」。真网关到上限会回 context_length_exceeded 才进报错路径，
 * 假网关永远不报这个错，所以报错路径由宿主单测覆盖，不在本文假装跑过。
 */

const FIRST_TURN = "第一轮暗号：青松-7749，请记住它。";
const SUMMARY_REPLY = "摘要：用户在验证长对话压缩；第一轮强调过的暗号是青松-7749，并要求原消息一条不删。";
const TURNS = 60;
/** 一条投喂折算 2000 token：第 15 轮附近跨过 57,600，正好在 45% 线上。 */
const TOKENS_PER_MESSAGE = 2_000;

interface FakeGateway {
  baseURL: string;
  /** 非摘要请求的 messages 全文，按到达顺序。用来证明「摘要真的进了模型上下文」。 */
  chatRequests: string[][];
  close: () => Promise<void>;
}

async function startGateway(): Promise<FakeGateway> {
  const chatRequests: string[][] = [];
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
      const messages = parsed.messages ?? [];
      const contents = messages.map((message) => String(message.content ?? ""));
      // 摘要请求：只有一条 user 消息，且是 compaction.ts 里那句固定提示
      const isSummary = contents.length === 1 && (contents[0] ?? "").includes("请将以下较早对话压缩");
      if (!isSummary) chatRequests.push(contents);
      const reply = isSummary ? SUMMARY_REPLY : `收到：${contents.at(-1) ?? ""}`;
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
    close: () => new Promise((done) => server.close(() => done())),
  };
}

async function launch(home: string): Promise<ElectronApplication> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 故意不设 HIBOT_MOCK_SCRIPT：这条要的是「用户自己配的模型」那条真实路径
  return electron.launch({ args: electronArgs(home), env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home } });
}

interface Bridge {
  origin: string;
  token: string;
}

async function bridge(app: ElectronApplication): Promise<Bridge> {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
}

async function hostGet<T>(base: Bridge, path: string): Promise<T> {
  const res = await fetch(`${base.origin}${path}`, { headers: { authorization: `Bearer ${base.token}` } });
  if (!res.ok) throw new Error(`GET ${path} 失败：HTTP ${res.status}`);
  return (await res.json()) as T;
}

interface StoredPage {
  messages: { role: string; parts: { kind: string; content: string }[] }[];
}

/** 库里到底记了几条压缩 part。虚拟列表会把滚出视口的行卸载，所以不能只数 DOM。 */
function countCompaction(page: StoredPage): number {
  return page.messages.flatMap((message) => message.parts).filter((part) => part.kind === "compaction").length;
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

/** 发一句、等回复落定。返回回复文本。 */
async function send(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
  await expect(win.locator("[data-testid=bot-text]").last()).toContainText(`收到：${text}`, {
    timeout: 20_000,
  });
}

test("长对话到 45% 折叠、原文可展开、摘要带得动第一轮的事，关掉开关不再折叠", async () => {
  test.setTimeout(300_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-compaction-"));
  const gateway = await startGateway();
  const app = await launch(home);

  try {
    const base = await bridge(app);
    const win = app.windows()[0] ?? (await app.firstWindow());
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    await dismissOnboarding(win);

    const saved = await fetch(`${base.origin}/v1/settings/model`, {
      method: "PUT",
      headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" },
      // 假密钥必须拼接构造：整串写进仓库会被 secret-scan 当真密钥拦下（交接文档 §6.3）
      body: JSON.stringify({ baseURL: gateway.baseURL, model: "compaction-model", apiKey: ["sk", "compaction", "dummy"].join("-") }),
    });
    expect(saved.status).toBe(200);
    await dismissOnboarding(win);

    const compactionPart = win.locator("[data-testid=compaction-part]");

    // 第 1 步：60 轮会话。前十轮明确不折叠——先证明「没到线不乱折」
    for (let turn = 1; turn <= TURNS; turn += 1) {
      await send(win, turn === 1 ? FIRST_TURN : `第 ${turn} 轮：继续往下聊`);
      if (turn === 10) await expect(compactionPart).toHaveCount(0);
    }

    // 第 2 步：45% 附近出现折叠条
    const folded = compactionPart.first();
    await expect(folded).toBeVisible({ timeout: 60_000 });
    await expect(folded.locator("summary")).toContainText(/更早的 \d+ 条已折叠/);

    // 第 4 步：展开能看到原文（折叠 payload 里带着被折叠消息的逐条文本）
    await dismissOnboarding(win);
    await folded.locator("summary").click();
    const originals = folded.locator("ol li");
    await expect(originals.first()).toContainText("青松-7749");
    await expect(originals.first()).toContainText("第一轮暗号");

    // 压缩不是删除：宿主这边消息一条没少，第一轮那句还在库里
    const sessions = await hostGet<{ sessions: { id: string }[] }>(base, "/v1/sessions");
    const sessionId = sessions.sessions[0]?.id;
    if (sessionId === undefined) throw new Error("会话没建出来");
    const page = await hostGet<StoredPage>(base, `/v1/sessions/${sessionId}/messages?limit=500`);
    expect(page.messages.length).toBe(TURNS * 2);
    const firstUser = page.messages.find((message) => message.role === "user");
    expect(firstUser?.parts.some((part) => part.content.includes("青松-7749"))).toBe(true);
    expect(page.messages.flatMap((message) => message.parts).filter((part) => part.kind === "compaction").length).toBeGreaterThan(0);

    // 第 5 步：第一轮的事仍在模型上下文里。
    // 压缩轮次里投喂集合只留最近 24 条，第一轮原文不在其中；这时请求里还能读到暗号，
    // 只可能是摘要那条 system 消息带进去的。找"带摘要的那次请求"而不是最后一次：
    // 压缩是按 45% 反复触发的，不是每轮都折。
    const withSummary = gateway.chatRequests.filter((request) =>
      request.some((content) => content.startsWith("更早对话摘要：")),
    );
    expect(withSummary.length).toBeGreaterThan(0);
    const proof = withSummary.at(-1) ?? [];
    expect(proof.some((content) => content.includes("青松-7749"))).toBe(true);
    expect(proof).not.toContain(FIRST_TURN);

    // 第 6 步：关掉开关，不再折叠
    const before = countCompaction(page);
    await win.locator("[data-testid=open-settings]").click();
    await win.locator("[data-testid=settings-nav-context]").click();
    const section = win.locator("[data-testid=settings-context]");
    await expect(section).toBeVisible({ timeout: 20_000 });
    await section.locator("input[type=checkbox]").click();
    await expect(section).toContainText("关闭后长对话到上限会报错");
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 这一轮用宿主接口确认：虚拟列表会把滚出视口的行卸载，DOM 里看不到不等于没发生
    await win.locator("[data-testid=composer]").fill("关掉压缩之后再问一句");
    await win.locator("[data-testid=composer]").press("Enter");
    const asked = "收到：关掉压缩之后再问一句";
    let after = page;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      after = await hostGet<StoredPage>(base, `/v1/sessions/${sessionId}/messages?limit=500`);
      if (after.messages.some((message) => message.role === "assistant" && message.parts.some((part) => part.content.includes(asked)))) break;
      await win.waitForTimeout(500);
    }
    expect(after.messages.some((message) => message.role === "assistant" && message.parts.some((part) => part.content.includes(asked)))).toBe(true);
    expect(countCompaction(after)).toBe(before);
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
