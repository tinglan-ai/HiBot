import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { electronArgs } from "./launch.js";

/**
 * Markdown 的真机验收。
 *
 * 需要一个长回复当样本，而 mock 网关只会回显/走工具，于是照 e2e/history.spec.ts 的
 * 做法：第一次启动让宿主建库，关掉后用 node:sqlite 直接插一条助手消息，再启动。
 * 那是宿主真实的库结构（迁移已跑过），不是桩数据——渲染路径和真实回复完全一致。
 *
 * 注意：本 spec 依赖 message-row 把机器人正文换成 <Markdown/>（另一位智能体的改动）。
 * 两边合并前它是红的，红在"根本没有 markdown 被渲染"，不是渲染器的问题。
 */

const __dirname = dirname(fileURLToPath(import.meta.url));

const TICK = String.fromCharCode(96);

/** 三个反引号围栏；样例里直接写出来会把模板串咬断 */
function fence(lang: string): string {
  return TICK + TICK + TICK + lang;
}

const MARKDOWN = [
  "## 步骤",
  "",
  "先跑 **构建**，再看 " + TICK + "dist" + TICK + " 目录，别忘了 *备份*。",
  "",
  "- 第一项：安装依赖",
  "- 第二项：跑测试",
  "",
  fence("ts"),
  "const answer = 42;",
  TICK + TICK + TICK,
  "",
  "| 列甲 | 列乙 |",
  "| --- | --- |",
  "| 一 | 二 |",
  "",
  '危险输入：<img src=x onerror="alert(1)">',
].join("\n");

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* Windows 上杀毒/索引服务可能还占着文件，交给系统清理 */
  }
}

async function launchApp(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 每个用例独立 user-data-dir：并行跑的兄弟 worktree 共用默认缓存目录时会直接启动失败
    args: electronArgs(home),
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

function seedReply(home: string, text: string): void {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (session === undefined) throw new Error("第一次启动没有创建会话，没法插测试消息");
    const now = Date.now();
    db.exec("BEGIN");
    try {
      db.prepare(
        "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
      ).run("md-user", session.id, "user", 1, null, now);
      db.prepare(
        "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
      ).run("md-user-part", "md-user", "看看 Markdown 渲染", now);

      db.prepare(
        "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
      ).run("md-bot", session.id, "assistant", 2, "default", now + 1);
      db.prepare(
        "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
      ).run("md-bot-part", "md-bot", text, now + 1);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

test("回复里的 Markdown 渲染成代码块/列表/表格，HTML 只当文本", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-markdown-"));
  try {
    await createStore(home);
    seedReply(home, MARKDOWN);
    const { app, win } = await launchApp(home);
    try {
      const botText = win.locator("[data-testid=bot-text]").last();
      const code = botText.locator("pre > code");
      await expect(code).toBeVisible({ timeout: 20_000 });

      // ① 围栏变成了 pre > code，正文里不应该再有字面的三个反引号
      await expect(code).toHaveText("const answer = 42;");
      await expect(botText).not.toContainText(TICK + TICK + TICK);

      // ② 列表是真正的 ul/li，不是带 "- " 的段落
      const items = botText.locator("ul > li");
      await expect(items).toHaveCount(2);
      await expect(items.first()).toHaveText("第一项：安装依赖");
      // 标题降到 h2，消息里不出现页面级标题
      await expect(botText.locator("h2")).toHaveText("步骤");
      await expect(botText.locator("h1")).toHaveCount(0);

      // 表格要求分隔行：有分隔行就成表，没写就还是纯文本（单测覆盖后者）
      await expect(botText.locator("table th")).toHaveCount(2);

      // ④ 模型写出来的 <img onerror> 只能是文本，不能变成元素
      await expect(botText.locator("img")).toHaveCount(0);
      await expect(botText).toContainText('<img src=x onerror="alert(1)">');

      // ③ 代码块的「复制」：点了要真的把代码写进剪贴板，并给出「已复制」反馈。
      // 这里把 navigator.clipboard 换成记录器而不是直接写系统剪贴板：
      // 无头 Electron 在并行跑的机器上读系统剪贴板既慢又不稳，而这条用例要验的是
      // "按钮 → copyText → 状态反馈"整条链路，剪贴板本身由 lib/clipboard.spec.ts 覆盖。
      await win.evaluate(() => {
        const store = window as unknown as { __copied?: string };
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: (value: string) => {
              store.__copied = value;
              return Promise.resolve();
            },
          },
        });
      });

      const copyButton = botText.locator(".md-code__copy");
      await expect(copyButton).toHaveText("复制");
      await copyButton.click();
      await expect(copyButton).toHaveText("已复制");
      // 可访问名字也跟着变：读屏用户能听到"已复制"
      await expect(botText.getByRole("button", { name: "已复制" })).toBeVisible();
      const copied = await win.evaluate(() => (window as unknown as { __copied?: string }).__copied);
      expect(copied).toBe("const answer = 42;");

      await win.screenshot({ path: resolve(__dirname, "../.tmp/markdown-chat.png") });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
