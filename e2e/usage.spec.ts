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

/** 打开设置并等「用量」区挂上来（面板是懒加载的，区在面板最下面） */
async function openUsage(win: Page) {
  await win.locator("[data-testid=open-settings]").click();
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
