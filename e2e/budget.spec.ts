import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 预算与超额处理的真机验收（M3「可靠」：钱不能悄悄花超）。
 *
 * 这条用例要证明的是**钱没花出去**，所以断言不是"界面显示了错误"，而是：
 * 1. 达到上限后那条消息**没有助手回复**——模型请求真的没发（不是发了再丢弃）；
 * 2. 错误文案说清了撞的是什么线、上限多少、能怎么办；
 * 3. 调高上限后同一句话能重新生成出来；
 * 4. 上限落在 budget.json 里，重启还在。
 *
 * mock 网关每轮回 10 输入 / 5 输出（packages/llm/src/mock.ts），所以聊一句 = 15 tokens，
 * 上限可以拿具体数字来设，不用"设得很小"这种蒙的写法。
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

/** 打开设置并等「用量」区与预算表单都挂上来（面板是懒加载的） */
async function openUsage(win: Page) {
  await win.locator("[data-testid=open-settings]").click();
  await win.getByTestId("settings-nav-usage").click();
  await expect(win.locator("[data-testid=settings-usage]")).toBeVisible({ timeout: 20_000 });
  await expect(win.locator("[data-testid=usage-budget]")).toBeVisible({ timeout: 20_000 });
}

/** 改一项上限并保存，顺手确认宿主回了"已保存" */
async function saveDailyTokens(win: Page, value: string): Promise<void> {
  await win.locator("[data-testid=budget-daily-tokens]").fill(value);
  await win.locator("[data-testid=budget-save]").click();
  await expect(win.locator("[data-testid=budget-note]")).toContainText("已保存", { timeout: 20_000 });
}

/** 提示条的底色：黄与红是两种不同的底，读计算样式才证明得了"颜色不是唯一载体的同时也没画错" */
async function bannerBackground(win: Page): Promise<string> {
  return await win
    .locator("[data-testid=usage-budget-banner]")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
}

test("预算：超限拦住不发请求，调高后同一句能重新生成，重启后上限还在", async () => {
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-budget-"));
  let started = await launch(home);
  try {
    // 先聊一句：用量 15 tokens，后面才有"水位"可谈
    await started.win.locator("[data-testid=composer]").fill("你好");
    await started.win.locator("[data-testid=composer]").press("Enter");
    await expect(started.win.locator("[data-testid=bot-text]").first()).toContainText("收到", {
      timeout: 20_000,
    });

    await openUsage(started.win);
    // 默认必须是不限：不许替用户编一个他没同意的上限
    await expect(started.win.locator("[data-testid=budget-daily-tokens]")).toHaveValue("");
    await expect(started.win.locator("[data-testid=budget-daily-usd]")).toHaveValue("");
    await expect(started.win.locator("[data-testid=budget-action-block]")).toBeChecked();
    // 没到 80% 之前不该有条：上来就报警会让人以为已经出事了
    await expect(started.win.locator("[data-testid=usage-budget-banner]")).toHaveCount(0);

    // 15 / 18 ≈ 83%：黄条，说清"到上限后会拦住"
    await saveDailyTokens(started.win, "18");
    const warnBanner = started.win.locator("[data-testid=usage-budget-banner]");
    await expect(warnBanner).toBeVisible({ timeout: 20_000 });
    await expect(warnBanner).toContainText("过了一半以上");
    await expect(warnBanner).toContainText("会拦住新的回复");
    const warnBg = await bannerBackground(started.win);

    // 15 / 1 = 1500%：红条，并且换了一种底色（黄与红必须看得出区别）
    await saveDailyTokens(started.win, "1");
    await expect(warnBanner).toContainText("额度用完了", { timeout: 20_000 });
    const dangerBg = await bannerBackground(started.win);
    expect(dangerBg).not.toBe(warnBg);

    await started.win.keyboard.press("Escape");
    await expect(started.win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 第二句：应当被拦住。等它出红字，并且**一条新的助手回复都不许出现**
    await started.win.locator("[data-testid=composer]").fill("这一句不该花钱");
    await started.win.locator("[data-testid=composer]").press("Enter");
    const errorText = started.win.locator("[data-testid=error-text]");
    await expect(errorText).toContainText("额度用完了", { timeout: 20_000 });
    await expect(errorText).toContainText("上限");
    await expect(errorText).toContainText("设置 → 用量");
    // 消息列表里只有第一轮那一条回复：这条被拦住的话一次模型请求都没发
    await expect(started.win.locator("[data-testid=bot-text]")).toHaveCount(1);

    // 错误条上要给出路：点「去调高」直接到设置（用户不用自己找）
    await started.win.locator("[data-testid=error-budget-limit]").click();
    await expect(started.win.locator("[data-testid=usage-budget]")).toBeVisible({ timeout: 20_000 });
    await saveDailyTokens(started.win, "1000000");
    await expect(started.win.locator("[data-testid=usage-budget-banner]")).toHaveCount(0, { timeout: 20_000 });
    await started.win.keyboard.press("Escape");
    await expect(started.win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 上限调高后，同一句话能重新生成：这是用户唯一的补救入口
    await expect(started.win.locator("[data-testid=error-retry]")).toBeVisible({ timeout: 10_000 });
    await started.win.locator("[data-testid=error-retry]").click();
    await expect(started.win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 20_000 });

    await started.app.close();

    // 落盘：上限写在 <HIBOT_HOME>/budget.json，不是内存里
    const saved = JSON.parse(readFileSync(join(home, "budget.json"), "utf8")) as {
      limits: { dailyTokens: number | null };
      action: string;
    };
    expect(saved.limits.dailyTokens).toBe(1_000_000);
    expect(saved.action).toBe("block");

    // 同一个数据目录重启：表单里还是那个上限（读的是文件，不是上次的界面状态）
    started = await launch(home);
    await openUsage(started.win);
    await expect(started.win.locator("[data-testid=budget-daily-tokens]")).toHaveValue("1000000", {
      timeout: 20_000,
    });
    await expect(started.win.locator("[data-testid=budget-action-block]")).toBeChecked();
    await expect(started.win.locator("[data-testid=usage-budget-banner]")).toHaveCount(0);
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});
