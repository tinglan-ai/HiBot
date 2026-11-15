import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 会话说历史分页的真机验收。
 *
 * 120+ 条消息没法靠 UI 一条条发（要等几十轮模型），所以先在 HIBOT_HOME 里让应用
 * 建好库并创建第一个会话，关闭后用 node:sqlite 直接插消息，再启动应用看真实渲染。
 * 这是宿主的真实库结构（迁移已跑过），不是桩数据。
 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows 上杀毒/索引服务可能还占着文件，交给系统清理 */
  }
}

async function launchApp(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 每个用例独立 user-data-dir：并行跑 E2E 的兄弟 worktree 会共用 Electron 默认缓存目录，
    // 抢同一个 disk cache 时启动直接 ECONNRESET（实测过）。HIBOT_HOME 管宿主数据，这个管 Chromium。
    args: [appRoot, `--user-data-dir=${join(home, "electron-user-data")}`],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/** 第一次启动：让宿主迁移建库并创建默认 Bot 的第一个会话，然后关掉好插数据 */
async function createStore(home: string): Promise<void> {
  const { app, win } = await launchApp(home);
  try {
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
  } finally {
    await app.close();
  }
}

/** 往默认会话里插 total 条消息；正文带序号，E2E 靠它认出是哪一条 */
function seedMessages(home: string, total: number): void {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (session === undefined) throw new Error("第一次启动没有创建会话，没法插测试消息");
    db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run("长对话", session.id);

    const now = Date.now();
    db.exec("BEGIN");
    try {
      for (let i = 1; i <= total; i += 1) {
        const id = `seed-${String(i).padStart(4, "0")}`;
        db.prepare(
          "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
        ).run(id, session.id, i % 2 === 1 ? "user" : "assistant", i, i % 2 === 0 ? "default" : null, now + i);
        db.prepare(
          "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
        ).run(`part-${id}`, id, `第 ${i} 条：这是一段用来验证长对话分页的正文。`, now + i);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

async function metrics(win: Page): Promise<{ scrollTop: number; scrollHeight: number; clientHeight: number }> {
  return await win.locator("[data-testid=chat-scroll]").evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
}

/** 某条消息相对滚动区顶部的偏移：加载更早后它应该还在 0 附近 */
async function offsetFromTop(win: Page, text: string): Promise<number> {
  return await win
    .locator(".msg", { hasText: text })
    .first()
    .evaluate((el) => {
      const scroller = document.querySelector("[data-testid=chat-scroll]");
      return el.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0);
    });
}

test("首屏只显示最近 50 条；加载更早保持滚动位置；切回会话恢复位置", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-history-"));
  try {
    await createStore(home);
    seedMessages(home, 130);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator(".msg")).toHaveCount(50, { timeout: 20_000 });
      await expect(win.locator(".thread")).toContainText("第 130 条");
      // 第 80 条在第二页，首屏不该有
      await expect(win.locator(".thread")).not.toContainText("第 80 条");

      const chat = win.locator("[data-testid=chat-scroll]");
      // 翻到最上面再点「加载更早」：按钮只在滚动内容顶部
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      const before = await metrics(win);
      await expect(win.locator("[data-testid=load-earlier]")).toBeVisible();
      await win.locator("[data-testid=load-earlier]").click();
      await expect(win.locator(".msg")).toHaveCount(100, { timeout: 10_000 });
      await expect(win.locator(".thread")).toContainText("第 31 条");

      const after = await metrics(win);
      expect(after.scrollHeight).toBeGreaterThan(before.scrollHeight + 100);
      // 刚才视口顶部是第 81 条；插入更早的 50 条后它应该还被顶在视口附近
      const anchorTop = await offsetFromTop(win, "第 81 条");
      expect(anchorTop).toBeGreaterThanOrEqual(-40);
      expect(anchorTop).toBeLessThan(200);

      // 再翻一页：从第 31 条往上补 1..30 条
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      await win.locator("[data-testid=load-earlier]").click();
      await expect(win.locator(".msg")).toHaveCount(130, { timeout: 10_000 });
      await expect(win.locator("[data-testid=load-earlier]")).toHaveCount(0);
      const anchor31 = await offsetFromTop(win, "第 31 条");
      expect(anchor31).toBeGreaterThanOrEqual(-40);
      expect(anchor31).toBeLessThan(200);

      // 切走再切回：每个 session 的 scrollTop 要记住
      await chat.evaluate((el) => {
        el.scrollTop = 1200;
      });
      const saved = await metrics(win);
      await win.locator("[data-testid=open-sessions]").click();
      await win.locator("[data-testid=session-new]").click();
      await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 10_000 });
      await expect(win.locator(".msg")).toHaveCount(0);

      await win.locator("[data-testid=open-sessions]").click();
      const firstSession = win.locator("[data-testid=session-item]").filter({ hasText: "长对话" });
      await expect(firstSession).toHaveCount(1);
      await firstSession.click();
      // 切回只拉最近 50 条（分页状态不跨会话保留），位置恢复到离开时
      await expect(win.locator(".msg")).toHaveCount(50, { timeout: 10_000 });
      const restored = await metrics(win);
      expect(Math.abs(restored.scrollTop - saved.scrollTop)).toBeLessThan(80);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("上翻后新消息不抢底，点「回到最新」回到底部", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-history-scroll-"));
  try {
    await createStore(home);
    seedMessages(home, 80);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator(".msg")).toHaveCount(50, { timeout: 20_000 });
      const chat = win.locator("[data-testid=chat-scroll]");
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(win.locator("[data-testid=back-to-latest]")).toBeVisible();
      const before = await metrics(win);

      await win.locator("[data-testid=composer]").fill("上翻时发的新消息");
      await win.locator("[data-testid=composer]").press("Enter");
      await expect(win.locator(".thread")).toContainText("上翻时发的新消息", { timeout: 20_000 });
      await expect.poll(async () => win.locator(".msg").count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(51);

      const after = await metrics(win);
      // 新消息没有把视口拽到底：scrollTop 基本不变，且仍在顶部附近
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThan(50);
      expect(after.scrollTop).toBeLessThan(100);
      await expect(win.locator("[data-testid=back-to-latest]")).toBeVisible();

      await win.locator("[data-testid=back-to-latest]").click();
      await expect
        .poll(async () => {
          const m = await metrics(win);
          return m.scrollHeight - m.scrollTop - m.clientHeight;
        }, { timeout: 10_000 })
        .toBeLessThan(50);
      await expect(win.locator("[data-testid=back-to-latest]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
