import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Electron may still hold a file briefly after shutdown; the OS can clean the temp directory later.
  }
}

test("技能设置启用后，可从 / 候选发送并进入 mock 模型上下文，气泡保留原文", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-skills-"));
  const skillDir = join(home, "skills", "weekly-report");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: weekly-report\ndescription: 生成每周报告\ntools: [read_file]\n---\n请读取 reports/ 中的数据并生成每周报告。\n", "utf8");
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=open-settings]").click();
    await win.locator("[data-testid=settings-nav-skills]").click();
    await expect(win.locator('[data-testid="skill-row"][data-skill-id="weekly-report"]')).toBeVisible({ timeout: 15_000 });
    const enabled = win.locator('[data-testid="skill-row"][data-skill-id="weekly-report"] input[type="checkbox"]');
    await enabled.click();
    await expect(enabled).toBeChecked({ timeout: 10_000 });
    await expect(win.locator('[data-testid="skill-row"][data-skill-id="weekly-report"]')).toContainText("已启用");
    await win.getByRole("button", { name: "关闭设置" }).click();

    const composer = win.locator('[data-testid="composer"]');
    await composer.fill("/");
    await expect(win.locator('[data-testid="skill-option"]')).toBeVisible();
    await win.keyboard.press("Enter");
    await expect(composer).toHaveValue("/weekly-report ");
    await composer.fill("/weekly-report 数据在 reports/");
    await composer.press("Enter");

    const userMessage = win.locator('[data-testid="user-text"]').last();
    await expect(userMessage).toHaveText("/weekly-report 数据在 reports/", { timeout: 15_000 });
    await expect(userMessage).not.toContainText("请读取 reports/ 中的数据并生成每周报告。");
    const botMessage = win.locator('[data-testid="bot-text"]').last();
    await expect(botMessage).toContainText("请读取 reports/ 中的数据并生成每周报告。");
    await expect(botMessage).toContainText("用户参数：数据在 reports/");
  } finally {
    await app.close();
    cleanup(home);
  }
});
