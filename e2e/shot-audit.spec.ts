import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 界面审计截图（不是断言用例，是给人看的）。
 *
 * "元素可见"断言抓不到"难看成什么样"：间距是否透气、暗色下层次是否糊成一片、
 * 空状态是不是只有一句干巴巴的话。这些只能看出来。
 *
 * 出图到 .tmp/audit-*.png，用 @audit 分组单独跑：
 *   corepack pnpm exec playwright test e2e/shot-audit.spec.ts --workers=1
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, "../.tmp");

/** 无头窗口里动画不推进，弹层会停在 opacity:0；截图前统一关掉 */
const FREEZE = "*,*::before,*::after{animation:none!important;transition:none!important}";

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完
  }
}

async function launch(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.addStyleTag({ content: FREEZE });
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  return { app, win };
}

async function shut(p: { app: ElectronApplication; win: Page }, home: string): Promise<void> {
  await p.app.close().catch(() => {});
  cleanup(home);
}

test("审计截图 @audit", async () => {
  test.setTimeout(300_000);
  mkdirSync(outDir, { recursive: true });
  const home = mkdtempSync(join(tmpdir(), "hibot-audit-"));
  const p = await launch(home);
  try {
    const { win } = p;

    // 首次启动的向导先过掉，否则挡住主界面
    if ((await win.locator("[data-testid=onboarding]").count()) > 0) {
      await win.locator("[data-testid=onboarding-skip]").click({ timeout: 5_000 }).catch(() => {});
      await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 10_000 });
    }

    // 空会话：这是用户每次新开对话看到的第一屏
    await win.screenshot({ path: join(outDir, "audit-empty.png") });

    // 有内容：一句问 + 一条回复
    await win.locator("[data-testid=composer]").fill("帮我把这周的销售数据整理成一个表格，按区域和品类分组，顺便标出环比下滑超过 10% 的行");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("收到", { timeout: 20_000 });
    await win.waitForTimeout(400);
    await win.screenshot({ path: join(outDir, "audit-chat-light.png") });

    // @候选：群聊里最难对齐的一处
    await win.locator("[data-testid=composer]").fill("@");
    await win.waitForTimeout(500);
    await win.screenshot({ path: join(outDir, "audit-mentions.png") });
    await win.locator("[data-testid=composer]").fill("");

    // 设置：默认落在第一个分区
    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 20_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: join(outDir, "audit-settings.png") });

    // 外观区：主题色、消息布局、减少动态效果挤在一起
    await win.getByTestId("settings-nav-appearance").click();
    await win.waitForTimeout(300);
    await win.screenshot({ path: join(outDir, "audit-appearance.png") });
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 命令面板
    await win.keyboard.press("Control+k");
    await win.waitForTimeout(400);
    await win.screenshot({ path: join(outDir, "audit-command.png") });
    await win.keyboard.press("Escape");
    await win.waitForTimeout(300);

    // 暗色：同一屏换主题，看层级有没有糊
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(300);
    await win.screenshot({ path: join(outDir, "audit-chat-dark.png") });

    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 20_000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: join(outDir, "audit-settings-dark.png") });
    await win.keyboard.press("Escape");
    await win.waitForTimeout(300);

    // 窄窗：820 宽时左栏收抽屉
    await win.setViewportSize({ width: 820, height: 700 });
    await win.waitForTimeout(500);
    await win.screenshot({ path: join(outDir, "audit-narrow.png") });
  } finally {
    await shut(p, home);
  }
});
