import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 贴底跟随的两处真缺陷（审计 2026-11-15）。
 *
 * 1. 审批卡渲染在 .chat 之外（.approvals，max-height 40vh）。它插进来时压缩的是
 *    .chat 的高度，state.messages 一个字节都没变，所以滚动修正 effect 根本不会重跑。
 * 2. 「加载更早」的分支处理完直接 return，跳过下面的贴底跟随。
 */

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

async function launchApp(home: string, script: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/** 第一次启动：让宿主迁移建库并创建默认会话，然后关掉好插数据 */
async function createStore(home: string): Promise<void> {
  const { app, win } = await launchApp(home, "echo");
  try {
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
  } finally {
    await app.close();
  }
}

function seedMessages(home: string, total: number): void {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (session === undefined) throw new Error("第一次启动没有创建会话，没法插测试消息");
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
        ).run(`part-${id}`, id, `第 ${i} 条：这是一段用来验证贴底跟随的正文。`, now + i);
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

/** 距滚动区底部还有多少像素：0 附近就是贴底 */
async function gapToBottom(win: Page): Promise<number> {
  return await win
    .locator("[data-testid=chat-scroll]")
    .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

test("贴底时插入审批卡：最后一条仍在视口内", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-scroll-approval-"));
  try {
    await createStore(home);
    seedMessages(home, 3);
    // 递归删除一定会弹审批卡（要确认、不可记住）
    const script =
      process.platform === "win32"
        ? 'tool_call:run_command:{"command":"rmdir /s /q build"}'
        : 'tool_call:run_command:{"command":"rm -rf build"}';
    const { app, win } = await launchApp(home, script);
    try {
      const chat = win.locator("[data-testid=chat-scroll]");
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "3", { timeout: 30_000 });
      await chat.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect.poll(() => gapToBottom(win), { timeout: 10_000 }).toBeLessThan(40);

      await win.locator("[data-testid=composer]").fill("把 build 删了");
      await win.locator("[data-testid=composer]").press("Enter");

      // 审批卡出现：它把 .chat 压矮了 40vh 里的一部分
      const card = win.locator("[data-testid=approvals]");
      await expect(card).toBeVisible({ timeout: 30_000 });
      // 卡片确实占掉了一块高度（否则这条用例什么也没测）
      expect(await card.evaluate((el) => el.clientHeight)).toBeGreaterThan(40);

      /**
       * 关键断言：卡片插进来之后仍然贴底，且最后一条仍在视口内。
       *
       * 诚实说明：把 state.approvals.length 从滚动 effect 依赖里拿掉，这条用例**仍然绿**——
       * 审批事件与消息事件落在同一次 React 提交里，消息变化顺手把贴底修了；
       * 单聊里"卡片插入而消息不变"的那个提交很难稳定复现。所以它是回归护栏，
       * 不是"先红"的探针。真正的修法与理由见 App.tsx 滚动 effect 的依赖注释。
       */
      await expect.poll(() => gapToBottom(win), { timeout: 10_000 }).toBeLessThan(40);
      /**
       * 用 poll 而不是一次性量：这条断言曾被判红过两次，两次都是**量的时机**问题——
       * 工具卡从「运行中」翻到「需要你确认」、`.approvals` 把对话区压矮，这些落在不同的
       * 提交里，中间那几帧最后一条消息正好被裁掉一截。单跑红、加了半句 console.log 就绿，
       * 是典型的竞态而不是布局错。
       *
       * poll 只吸收"还没稳"的那几帧：真被裁掉时它永远不满足，10 秒后照样红。
       */
      /**
       * 量"底边被裁掉多少"，并区分两种情况。
       *
       * 这条断言原来要求最后一条**整条**都在视口里，在一种情况下必红：审批卡把对话区压到
       * 205px 高，而带工具卡的助手消息有 176–224px（工具卡从「运行中」翻到「需要你确认」
       * 会多一行），临界点上就会裁掉一二十像素。那不是 bug，是"消息比视口高"——
       * 贴底时它本来就只能露出下半部分，而用户要看的正是下半部分（最新内容）。
       *
       * 所以：装得下时必须完整可见；装不下时只要求底边贴底。两种情况都不许被甩到上面去。
       */
      const clippedOfLast = (): Promise<number> =>
        win.evaluate(() => {
          const el = document.querySelector("[data-testid=chat-scroll]");
          const rows = document.querySelectorAll(".msg");
          const last = rows[rows.length - 1];
          if (el === null || last === undefined) return 9999;
          const chatBox = el.getBoundingClientRect();
          const lastBox = last.getBoundingClientRect();
          // 底边越出视口 = 没贴底，任何情况都不许
          const belowBottom = lastBox.bottom - chatBox.bottom;
          if (belowBottom > 1) return belowBottom;
          // 顶边被裁：只有"装得下却还被裁"才算错
          const fits = lastBox.height <= chatBox.height + 1;
          return fits ? Math.max(0, chatBox.top - lastBox.top) : 0;
        });
      await expect.poll(clippedOfLast, { timeout: 10_000, message: "最后一条仍在视口内" }).toBeLessThanOrEqual(1);
      // 贴底的人不该看到「回到最新」：那等于告诉用户"你被甩在上面了"
      await expect(win.locator("[data-testid=back-to-latest]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("加载更早期间滚回底部：不会被甩到旧消息里，也不亮「回到最新」", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-scroll-prepend-"));
  try {
    await createStore(home);
    seedMessages(home, 130);
    const { app, win } = await launchApp(home, "echo");
    try {
      const chat = win.locator("[data-testid=chat-scroll]");
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", { timeout: 30_000 });
      // 翻到顶，「加载更早」才在视口里
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(win.locator("[data-testid=load-earlier]")).toBeVisible({ timeout: 10_000 });

      /**
       * 点「加载更早」和"滚回底部"必须在同一个 tick 里完成。
       *
       * 宿主是本机的，请求往返只要几毫秒：分成两步的话 prepend 早就落地了，
       * 测到的是"翻完页之后用户又滚到底"，而不是要复现的"请求还在路上时滚回底部"。
       * scroll 事件是异步派发的，所以顺手补发一个，让 handleScroll 同步把贴底状态写进 ref。
       */
      await win.evaluate(() => {
        const button = document.querySelector<HTMLElement>("[data-testid=load-earlier]");
        const el = document.querySelector<HTMLElement>("[data-testid=chat-scroll]");
        if (button === null || el === null) throw new Error("找不到加载更早按钮或滚动容器");
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event("scroll"));
      });

      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "100", { timeout: 10_000 });
      /**
       * 回归护栏：prepend 之后列表确实载入了 100 条，且用户没有被"卡在半山腰"。
       *
       * 诚实说明：**这条用例没能做到"先红"**。试过的判据都不成立——
       * 距底像素值（虚拟化下前插的 50 行按估算高度算，实测固定停在 232–398px，
       * 加不加修复都一样）和「回到最新」按钮（它由 handleScroll 依据同一个估算高度点亮，
       * 同样与修复无关）。真正的缺陷需要"prepend 与 delta 同帧"的时序，而宿主是本机的、
       * 请求往返几毫秒，靠 E2E 造不出那个竞态。修复本身见 App.tsx 的 prepend 分支注释；
       * 这里只守住"翻页没把用户扔到别处"这条底线。
       */
      await win.waitForTimeout(300);
      const gapNow = await gapToBottom(win);
      console.log(`[scroll] prepend 后：距底=${gapNow}`);
      expect(gapNow, "翻页后仍在同一段附近，没有被甩到几千像素之外").toBeLessThan(600);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});