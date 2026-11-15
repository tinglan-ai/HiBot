import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

async function openApp() {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-ui-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      win,
      async close(): Promise<void> {
        await app.close();
        rmSync(home, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
}

test("每个会话的草稿互不串台，切回来还在", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });

    await win.locator("[data-testid=bot-item]").filter({ hasText: "HiBot" }).click();
    const composer = win.locator("[data-testid=composer]");
    await composer.fill("HiBot 的草稿");
    await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();
    await expect(composer).toHaveValue("");
    await composer.fill("小周的草稿");

    await win.locator("[data-testid=bot-item]").filter({ hasText: "HiBot" }).click();
    await expect(composer).toHaveValue("HiBot 的草稿");
    await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();
    await expect(composer).toHaveValue("小周的草稿");
  } finally {
    await session.close();
  }
});

test("在人格框里打字，焦点不会跳回名字栏", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=persona-view-markdown]").click();
    const persona = win.locator("[data-testid=bot-persona]");
    await persona.click();
    await persona.press("End");
    await persona.type("abc");
    await expect(persona).toHaveValue(/abc$/);
    const active = await win.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    expect(active).toBe("bot-persona");
  } finally {
    await session.close();
  }
});
