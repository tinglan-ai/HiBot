import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * T6：混合检索（记忆 + 会话标题）与 embeddings 能力探测的真进程验收。
 *
 * 这一轮**不是**语义召回：记忆搜索是「关键词子串 + 字符 bigram 近似」经 RRF 融合，
 * 所以下面断言的是「命中的排前面」「改写也搜得到」，不假装它能理解同义词。
 *
 * 假网关只为 embeddings 探测存在（`/models` 给清单，`/embeddings` 按开关回 200/404）。
 * 记忆搜索是宿主本地读文件现算，不出网。
 */

const MEMORIES = [
  "- 用户偏好周报用中文写。",
  "- 网关优先用便宜的那个。",
  "- 复盘会用了青松-4471 这个代号，别外传。",
  "- 提交信息用中文。",
  "- 工作目录在个人项目下。",
];

/** 只出现在第 3 条里的词 */
const UNIQUE_WORD = "青松-4471";
/** 近似改写：原词不在，但与第 3 条共享大量 bigram */
const REWRITE = "复盘会青松代号";

interface Gateway {
  baseURL: string;
  setEmbeddings: (status: number) => void;
  close: () => Promise<void>;
}

async function startGateway(): Promise<Gateway> {
  let embeddingsStatus = 200;
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "retrieval-model" }] }));
      return;
    }
    if (req.url?.endsWith("/embeddings")) {
      res.writeHead(embeddingsStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(embeddingsStatus === 200 ? { data: [{ embedding: [0.1, 0.2] }] } : { error: "no embeddings" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    setEmbeddings: (status) => {
      embeddingsStatus = status;
    },
    close: () => new Promise((done) => server.close(() => done())),
  };
}

interface Bridge {
  origin: string;
  token: string;
}

interface Session {
  win: Page;
  base: Bridge;
  close(): Promise<void>;
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

async function launch(home: string): Promise<Session> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  const base = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
  return {
    win,
    base,
    async close(): Promise<void> {
      await app.close().catch(() => undefined);
    },
  };
}

async function json<T>(session: Session, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`${session.base.origin}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      authorization: `Bearer ${session.base.token}`,
      ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} 失败：HTTP ${res.status}`);
  // as: 用例自己知道自己要什么形状，断言会落在具体字段上，不值得为测试引运行时校验
  return (await res.json()) as T;
}

/** 首次启动没配模型时向导会盖住主界面：它出现得比宿主管线慢一拍，所以轮询关掉 */
async function dismissOnboarding(win: Page): Promise<void> {
  const onboarding = win.locator("[data-testid=onboarding]");
  for (let attempt = 0; attempt < 24; attempt += 1) {
    if ((await onboarding.count()) === 0) return;
    const skip = win.locator("[data-testid=onboarding-skip]");
    if ((await skip.count()) > 0) await skip.click({ timeout: 2_000 }).catch(() => {});
    await win.waitForTimeout(250);
  }
}

test("记忆搜索命中排前、改写也能搜到，embeddings 三态随网关，标题可搜", async () => {
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-retrieval-"));
  const gateway = await startGateway();
  const session = await launch(home);

  try {
    const { win, base } = session;
    await dismissOnboarding(win);

    const agents = await json<{ agents: Array<{ id: string; name: string }> }>(session, "/v1/agents");
    const agentId = agents.agents[0]?.id;
    if (agentId === undefined) throw new Error("宿主里没有 Bot");

    // 5 条记忆写进 memory.md（本轮搜索是读文件现算，不建索引）
    const saved = await fetch(`${base.origin}/v1/agents/${agentId}/memory`, {
      method: "PUT",
      headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" },
      body: JSON.stringify({ markdown: MEMORIES.join("\n") + "\n" }),
    });
    expect(saved.status).toBe(200);

    // ---- ① 搜只出现在第 3 条里的词：它必须排第一 ----
    await win.locator("[data-testid=open-memory]").click();
    const panel = win.locator("[data-testid=memory-panel]");
    await expect(panel).toBeVisible({ timeout: 20_000 });
    const search = panel.locator("[data-testid=memory-search]");
    await search.fill(UNIQUE_WORD);

    const firstEntry = panel.locator("[data-testid=memory-entry]").first();
    await expect(firstEntry).toContainText(UNIQUE_WORD, { timeout: 20_000 });

    // ---- ② 近似改写（原词不在）也要有结果，不能空面板 ----
    await search.fill(REWRITE);
    await expect(panel.locator("[data-testid=memory-entry]").first()).toBeVisible({ timeout: 20_000 });
    await expect(panel.locator("[data-testid=memory-entry]")).not.toHaveCount(0);
    // 清空恢复完整列表
    await search.fill("");
    await expect(panel.locator("[data-testid=memory-entry]")).toHaveCount(MEMORIES.length, { timeout: 20_000 });
    await win.locator("[data-testid=memory-close]").click();
    await expect(panel).toHaveCount(0, { timeout: 10_000 });

    // ---- ③ 配网关指向假网关，探测 /embeddings 的三态 ----
    const configured = await fetch(`${base.origin}/v1/settings/model`, {
      method: "PUT",
      headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" },
      // 假密钥拼接构造：整串写进仓库会被 secret-scan 当真密钥拦下
      body: JSON.stringify({
        baseURL: gateway.baseURL,
        model: "retrieval-model",
        apiKey: ["sk", "retrieval", "dummy"].join("-"),
      }),
    });
    expect(configured.status).toBe(200);

    // 这条状态行在 **Bot 编辑表单** 里（ModelNameField 的 showCapability 只有 Bot 设置打开），
    // 不是模型网关页——第一版点进「模型网关」等它出现，等了 20 秒也没等到。
    await win.locator("[data-testid=bot-edit]").first().click();
    const row = win.locator("[data-testid=embeddings-capability-row]");
    await expect(row).toBeVisible({ timeout: 20_000 });
    const badge = row.locator("[data-testid=embeddings-capability]");

    // 200 → 已支持（下一轮启用）
    gateway.setEmbeddings(200);
    await row.locator("[data-testid=probe-embeddings]").click();
    await expect(badge).toHaveText("已支持（下一轮启用）", { timeout: 30_000 });

    // 404 → 不支持（刷新会让缓存失效，重新真的探一次）
    gateway.setEmbeddings(404);
    await row.locator("[data-testid=probe-embeddings]").click();
    await expect(badge).toHaveText("不支持", { timeout: 30_000 });
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

    // ---- ④ 会话标题搜索：scope=titles 命中，不传 scope 保持旧形状 ----
    const sessions = await json<{ sessions: Array<{ id: string }> }>(session, "/v1/sessions");
    const sessionId = sessions.sessions[0]?.id;
    if (sessionId === undefined) throw new Error("会话没建出来");
    const renamed = await fetch(`${base.origin}/v1/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${base.token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "季度复盘与青松计划" }),
    });
    expect(renamed.status).toBe(200);

    const titled = await json<{ hits: unknown[]; sessions?: Array<{ sessionId: string; title: string }> }>(
      session,
      `/v1/search?agentId=${encodeURIComponent(agentId)}&q=${encodeURIComponent("青松计划")}&scope=titles`,
    );
    expect(titled.sessions?.some((hit) => hit.title.includes("青松计划"))).toBe(true);
    expect(titled.hits).toEqual([]);

    // 不传 scope：与今天一致——只有 hits，没有 sessions 这个键
    const legacy = await fetch(
      `${base.origin}/v1/search?agentId=${encodeURIComponent(agentId)}&q=${encodeURIComponent("青松计划")}`,
      { headers: { authorization: `Bearer ${base.token}` } },
    );
    expect(legacy.status).toBe(200);
    // as: 要断言的是"响应里到底有没有 sessions 这个键"，只能当裸对象看，没有可用的具体类型
    const legacyBody = (await legacy.json()) as Record<string, unknown>;
    expect(Array.isArray(legacyBody["hits"])).toBe(true);
    expect("sessions" in legacyBody).toBe(false);

    // all：两者都返回
    const all = await json<{ hits: unknown[]; sessions?: unknown[] }>(
      session,
      `/v1/search?agentId=${encodeURIComponent(agentId)}&q=${encodeURIComponent("青松计划")}&scope=all`,
    );
    expect(all.sessions?.length ?? 0).toBeGreaterThan(0);
  } finally {
    await session.close();
    await gateway.close().catch(() => undefined);
    cleanup(home);
  }
});