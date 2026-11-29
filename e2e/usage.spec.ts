import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 用量与花费的真机验收（M3「可靠」第一块）。
 *
 * 验三件只有在真进程 + 真 sqlite 里才成立的事：
 * 1. 网关回了 usage → 设置里的「用量」区立刻有数（token 与估算花费）；
 * 2. 同一个数据目录重启后数字还在——这条是"落库"唯一能证明自己的方式；
 * 3. 没有任何用量时说的是人话，不是三个 0。
 *
 * mock 网关每一轮回 10 输入 / 5 输出 token（packages/llm/src/mock.ts），
 * 所以一轮对话 = 15 tokens，可以拿具体数字来断言，不用"大于 0"这种蒙的写法。
 */

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    // Windows 上退出后可能还被占用，交给系统清理
  }
}

async function launch(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  return { app, win };
}

/** 打开设置并选中「用量」。 */
async function openUsage(win: Page) {
  await win.locator("[data-testid=open-settings]").click();
  await win.getByTestId("settings-nav-usage").click();
  const section = win.locator("[data-testid=settings-usage]");
  await expect(section).toBeVisible({ timeout: 20_000 });
  return section;
}

test("用量：聊一句就记上 token 与估算花费，重启后仍在", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-usage-"));
  let started = await launch(home);
  try {
    // 一句都没聊过时给的是人话，而不是三个 0（0 看起来像统计坏了）
    let section = await openUsage(started.win);
    await expect(section.locator("[data-testid=usage-empty]")).toBeVisible({ timeout: 20_000 });
    await expect(section.locator("[data-testid=usage-empty]")).toContainText("还没有用量记录");

    // 这句话必须在场：钱是折算出来的，账单在供应商那边
    await expect(section.locator("[data-testid=usage-note]")).toContainText("估算");

    await started.win.keyboard.press("Escape");
    await expect(started.win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 一轮对话：mock 网关回 usage 10 + 5
    await started.win.locator("[data-testid=composer]").fill("你好");
    await started.win.locator("[data-testid=composer]").press("Enter");
    await expect(started.win.locator("[data-testid=bot-text]").first()).toContainText("收到", { timeout: 20_000 });

    section = await openUsage(started.win);
    await expect(section.locator("[data-testid=usage-today-tokens]")).toHaveText("15 tokens", { timeout: 20_000 });
    await expect(section.locator("[data-testid=usage-week-tokens]")).toHaveText("15 tokens");
    await expect(section.locator("[data-testid=usage-all-tokens]")).toHaveText("15 tokens");

    // 钱是"估算"：量小到不到一分钱时显示 <$0.01，而不是 $0.00 谎称免费
    await expect(section.locator("[data-testid=usage-all-cost]")).toHaveText(/≈\s*<\$0\.01/);

    // 按 Bot：只有一只，名字来自宿主（渲染器不自己查 agents）
    const agentRows = section.locator("[data-testid=usage-agent]");
    await expect(agentRows).toHaveCount(1);
    await expect(agentRows.first()).toContainText("HiBot");
    await expect(agentRows.first()).toContainText("15 tokens");

    await started.app.close();

    // 同一个数据目录重启：数字还在，说明它落的是库不是内存
    started = await launch(home);
    section = await openUsage(started.win);
    await expect(section.locator("[data-testid=usage-all-tokens]")).toHaveText("15 tokens", { timeout: 20_000 });
    await expect(section.locator("[data-testid=usage-agent]")).toHaveCount(1);
    await expect(section.locator("[data-testid=usage-agent]").first()).toContainText("15 tokens");
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});
/**
 * 假网关：说 OpenAI 协议的真 HTTP 服务，回一句话，并在最后一个 chunk 里带上 usage。
 *
 * 为什么不用 HIBOT_MOCK_SCRIPT：注入的替身只有一个 provider id，"按网关"这件事
 * 在它面前根本不存在——两条用量会落进同一个分组。这里走的是用户自己配网关的
 * 真实路径（密钥经 safeStorage 落盘、请求真的发到 127.0.0.1）。
 *
 * 用量故意给 200k 输入 / 100k 输出：小于一分钱时两行都显示 <$0.01，比不出大小；
 * 这个量下 gpt-4o 是 $1.50、gpt-4o-mini 是 $0.09，排序对错一眼看得出来。
 */
async function startGateway(model: string, reply: string) {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n` +
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 200_000, completion_tokens: 100_000 },
        })}\n\n` +
        "data: [DONE]\n\n",
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    close: (): Promise<void> => new Promise((done) => server.close(() => done())),
  };
}

/**
 * 「按网关」：两个网关各聊一句，用量页要看得出贵的那家花了多少。
 *
 * 断言全是"用户能看见的东西"：网关名（来自宿主配置）、模型、估算金额从多到少。
 * 金额是折算的，所以带「≈」；这两个数字能不能比大小，只有真跑两轮才证明得了。
 */
test("按网关：两个网关各聊一句，用量按金额从多到少排两行", async () => {
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-usage-provider-"));
  const cheap = await startGateway("gpt-4o-mini", "便宜网关的回话");
  const expensive = await startGateway("gpt-4o", "贵网关的回话");
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 不设 HIBOT_MOCK_SCRIPT：要的就是"用户自己配的网关"这条真实路径
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });

    // 首次启动没配模型：向导会盖住主界面，像真实用户一样跳过
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    // 第一个网关成为默认（便宜那家）
    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("便宜网关");
    await win.locator("[data-testid=settings-baseurl]").fill(cheap.baseURL);
    await win.locator("[data-testid=settings-model]").fill("gpt-4o-mini");
    await win.locator("[data-testid=settings-apikey]").fill("sk-cheap-1111");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });

    // 第二个网关：贵那家
    await win.locator("[data-testid=settings-provider-add]").click();
    await win.locator("[data-testid=settings-provider-name]").fill("贵网关");
    await win.locator("[data-testid=settings-baseurl]").fill(expensive.baseURL);
    await win.locator("[data-testid=settings-model]").fill("gpt-4o");
    await win.locator("[data-testid=settings-apikey]").fill("sk-expensive-2222");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(2, { timeout: 10_000 });

    await win.getByRole("button", { name: "关闭" }).click();
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 默认 Bot 走默认网关
    await win.locator("[data-testid=composer]").fill("第一句");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("便宜网关的回话", {
      timeout: 30_000,
    });

    // 新建一只 Bot 指定走贵那家，再聊一句
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小贵");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小贵", { timeout: 10_000 });
    await win.locator("[data-testid=current-bot]").click();
    await expect(win.locator("[data-testid=bot-provider]")).toBeVisible({ timeout: 10_000 });
    await win.locator("[data-testid=bot-provider]").selectOption({ label: "贵网关（gpt-4o）" });
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

    await win.locator("[data-testid=composer]").fill("第二句");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("贵网关的回话", {
      timeout: 30_000,
    });

    // 设置 → 用量 → 按网关
    const section = await openUsage(win);
    const rows = section.locator("[data-testid=usage-provider-row]");
    // 两个网关 = 两行：provider_id 写死成同一个值的话这里只会剩一行
    await expect(rows).toHaveCount(2, { timeout: 20_000 });

    // 金额从多到少：gpt-4o 那一行在前，名字与模型都对得上配置
    await expect(rows.nth(0).locator("[data-testid=usage-provider-name]")).toHaveText("贵网关");
    await expect(rows.nth(0).locator("[data-testid=usage-provider-model]")).toHaveText("gpt-4o");
    await expect(rows.nth(0).locator("[data-testid=usage-provider-cost]")).toHaveText("≈ $1.50");
    await expect(rows.nth(0).locator("[data-testid=usage-provider-requests]")).toHaveText("1");

    await expect(rows.nth(1).locator("[data-testid=usage-provider-name]")).toHaveText("便宜网关");
    await expect(rows.nth(1).locator("[data-testid=usage-provider-model]")).toHaveText("gpt-4o-mini");
    await expect(rows.nth(1).locator("[data-testid=usage-provider-cost]")).toHaveText("≈ $0.09");

    /*
     * 视觉清单 #1：6 位数的 token 数会被 ellipsis 截成「600,000 to...」。
     * 改前三张卡都量到 scrollWidth 100 > clientWidth 88（420px 面板）；
     * 这条断言要的是"数字整个放得下"，不是"看起来差不多"。
     */
    await expect(section.locator("[data-testid=usage-all-tokens]")).toHaveText("600,000 tokens");
    const tokenCells = await section.locator(".usage__stat-tokens").evaluateAll((els) =>
      els.map((el) => ({
        text: el.textContent ?? "",
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      })),
    );
    expect(tokenCells).toHaveLength(3);
    for (const cell of tokenCells) {
      expect(cell.scrollWidth, `"${cell.text}" 被截断了`).toBeLessThanOrEqual(cell.clientWidth);
    }

    // 三张卡同高：token 数换行时只有一格长高的话，底边会参差
    const cardHeights = await section.locator(".usage__stat").evaluateAll((els) =>
      els.map((el) => Math.round(el.getBoundingClientRect().height)),
    );
    expect(new Set(cardHeights).size).toBe(1);

    // 那句"这是估算、不是账单"不能因为多了一张表就消失
    await expect(section.locator("[data-testid=usage-note]")).toContainText("估算");
  } finally {
    await app.close().catch(() => {});
    await cheap.close().catch(() => {});
    await expensive.close().catch(() => {});
    cleanup(home);
  }
});

/**
 * 任务详情里的「本任务 ≈ N tokens」。
 *
 * 只有"这一轮刚好起了一个后台任务"时这条用量才归到任务名下（见 host 的 TurnState.taskIds）：
 * 一轮起两条命令时分不清谁花了多少，平摊出来的数字是编的。这里跑一条会转后台的命令，
 * 把"回合 → 任务 → 花费"这条链在真进程里走通。
 */
test("任务详情：这一轮的用量挂在任务名下", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-usage-task-"));
  // 活着不退出：5 秒后转后台，任务才存在，回合收尾时才有东西可挂
  const command = 'node -e "setTimeout(() => {}, 60000)"';
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: {
      ...env,
      HIBOT_HEADLESS: "1",
      HIBOT_HOME: home,
      // 第一轮让模型调 run_command，第二轮才回文本 + usage（10 输入 / 5 输出）
      HIBOT_MOCK_SCRIPT: `tool_call:run_command:${JSON.stringify({ command })}`,
    },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=composer]").fill("跑个长任务");
    await win.locator("[data-testid=composer]").press("Enter");

    // 任务落库后徽标才亮（发消息 → 审批自动放行 → 5 秒转后台 → 列表轮询）
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 40_000 });
    await win.locator("[data-testid=open-jobs]").click();
    await win.locator("[data-testid=job-view]").first().click();

    const usageLine = win.locator("[data-testid=task-usage]");
    await expect(usageLine).toBeVisible({ timeout: 20_000 });
    await expect(usageLine).toContainText("本任务 ≈ 15 tokens");
    // 金额跟着来，但必须是"估算"的语气（≈）
    await expect(usageLine).toContainText("≈");

    // 收尾：别留一个 60 秒的孤儿命令
    await win.locator("[data-testid=job-stop]").first().click();
    await expect(win.locator("[data-testid=job-status]")).toHaveText(/已停止/, { timeout: 20_000 });
  } finally {
    await app.close().catch(() => {});
    cleanup(home);
  }
});
