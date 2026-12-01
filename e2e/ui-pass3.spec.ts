import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完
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
  return { app, win };
}

test("设置面板关闭有退场过渡，结束后卸载且焦点回到触发按钮", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-pass3-exit-"));
  const started = await launch(home);
  try {
    const { win } = started;
    const openBtn = win.locator("[data-testid=open-settings]");
    await openBtn.click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 20_000 });

    await win.locator(".dialog-close").click();
    // 退场期间节点仍在（带 settings--closing），不是瞬间消失
    await expect(win.locator("[data-testid=settings-backdrop].settings--closing")).toBeVisible({ timeout: 2_000 });
    // 200ms 退场结束后真正卸载，焦点回到触发按钮
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 5_000 });
    await expect(openBtn).toBeFocused({ timeout: 5_000 });
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});

test("命令面板与设置面板使用不同的入场动画（command-rise vs settings-rise）", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-pass3-anim-"));
  const started = await launch(home);
  try {
    const { win } = started;
    await win.locator("[data-testid=open-settings]").click();
    const settingsPanel = win.locator("[data-testid=settings-panel]");
    await expect(settingsPanel).toBeVisible({ timeout: 20_000 });
    const settingsAnim = await settingsPanel.evaluate((el) => getComputedStyle(el).animationName);
    expect(settingsAnim).toContain("settings-rise");

    await win.keyboard.press("Escape");
    await expect(settingsPanel).toHaveCount(0, { timeout: 5_000 });

    await win.keyboard.press("Control+k");
    const cmdPanel = win.locator("[data-testid=command-palette]");
    await expect(cmdPanel).toBeVisible({ timeout: 20_000 });
    const cmdAnim = await cmdPanel.evaluate((el) => getComputedStyle(el).animationName);
    expect(cmdAnim).toContain("command-rise");
    expect(cmdAnim).not.toBe(settingsAnim);
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});

test("长会话虚拟列表滚到底仍可见最后一条，展开细节后视口锚点不跳", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-pass3-vlist-"));
  // 1. 先建库并创建默认会话
  {
    const first = await launch(home);
    try {
      await expect(first.win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
    } finally {
      await first.app.close().catch(() => {});
    }
  }
  // 2. 注入 220 条消息，让虚拟列表生效，最后一条含可展开的思考过程
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string };
    const insertMsg = db.prepare(
      "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)",
    );
    const insertPart = db.prepare(
      "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const base = Date.now() - 220 * 60_000;
    for (let i = 1; i <= 220; i += 1) {
      const mid = `pass3-msg-${i}`;
      const ts = base + i * 60_000;
      const role = i % 2 === 1 ? "user" : "assistant";
      insertMsg.run(mid, session.id, role, i + 10, ts);
      if (i === 219) {
        insertPart.run(`pass3-part-r-${i}`, mid, "reasoning", 0, "思考步骤：".repeat(20), ts);
      }
      insertPart.run(`pass3-part-${i}`, mid, "text", 1, `第 ${i} 条长会话验证消息`, ts);
    }
  } finally {
    db.close();
  }

  const started = await launch(home);
  try {
    const { win } = started;
    const viewport = win.locator("[data-scroll-viewport=true]");
    await expect(viewport).toBeVisible({ timeout: 20_000 });

    // 滚到底，确认第 220 条可见
    await viewport.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const lastMsg = win.locator(".msg", { hasText: "第 220 条长会话验证消息" });
    await expect(lastMsg).toBeVisible({ timeout: 15_000 });

    // 展开第 219 条的思考过程，最后一条仍可见（视口未大幅跳走）
    const reasoning = win.locator("[data-testid=msg-reasoning]").last();
    await reasoning.locator("summary").click();
    await expect(lastMsg).toBeVisible({ timeout: 5_000 });
  } finally {
    await started.app.close().catch(() => {});
    cleanup(home);
  }
});
