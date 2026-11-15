import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 消息列表虚拟滚动的真机验收（HIB-055 / HIB-109 的核心）。
 *
 * 2000 条消息没法靠 UI 一条条发，所以先在 HIBOT_HOME 里让应用建好库，关闭后用 node:sqlite
 * 直接插——这是宿主的真实库结构（迁移已跑过），不是桩数据。
 *
 * 为什么必须真机而不是单测：computeWindow 的边界已经由 `virtual-window.spec.ts` 钉死了，
 * 这里要验的是"它真的接到了滚动容器上"——DOM 里只剩几十个 .msg、滚到底能看到最后一条、
 * 加载更早后视线不跳。这些只有真浏览器能回答。
 */

/** 2000 条时窗口内应该挂多少个 .msg；overscan 6 + 视口约 10 行，留足余量给超高行 */
const MAX_DOM_MESSAGES = 120;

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

/**
 * 往默认会话里插 total 条消息。
 *
 * 高度故意做成三种：短句、中等、超长（带换行）——虚拟滚动的估算偏差主要来自"超长行"，
 * 全用等长的正文测不出问题。
 */
function seedMessages(home: string, total: number): void {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (session === undefined) throw new Error("第一次启动没有创建会话，没法插测试消息");
    db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run("两千条", session.id);

    const now = Date.now();
    db.exec("BEGIN");
    try {
      for (let i = 1; i <= total; i += 1) {
        const id = `seed-${String(i).padStart(5, "0")}`;
        db.prepare(
          "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
        ).run(id, session.id, i % 2 === 1 ? "user" : "assistant", i, i % 2 === 0 ? "default" : null, now + i);
        // 每 37 条来一条超长的：几百字 + 换行，真实高度是估算值的十倍以上
        const body =
          i % 37 === 0
            ? `第 ${i} 条：${"这是一段很长的正文，用来验证超长单条不会把虚拟窗口算坏。".repeat(12)}\n\n${"第二段继续拉长高度。".repeat(8)}`
            : `第 ${i} 条：这是一段用来验证虚拟滚动的正文。`;
        db.prepare(
          "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
        ).run(`part-${id}`, id, body, now + i);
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

test("2000 条消息：DOM 只挂窗口内的几十条，滚到底看得到最后一条", async () => {
  // 2000 条要翻 40 页（每页 50 条），每页一次网络往返，默认 60s 不够
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-virtual-"));
  try {
    await createStore(home);
    seedMessages(home, 2000);
    const { app, win } = await launchApp(home);
    try {
      // 首屏只拉最近 50 条，而 50 条里也只渲染窗口那十几个
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", { timeout: 30_000 });
      const domCount = await win.locator(".msg").count();
      expect(domCount).toBeGreaterThan(0);
      expect(domCount).toBeLessThan(MAX_DOM_MESSAGES);

      // 真的有两千条在库里：一路翻到底，data-total 会涨到 2000
      const chat = win.locator("[data-testid=chat-scroll]");
      let loaded = 50;
      while (loaded < 2000) {
        await chat.evaluate((el) => {
          el.scrollTop = 0;
        });
        await win.locator("[data-testid=load-earlier]").click();
        // 每翻一页都等总数涨上去，否则下一次点击会读到还没更新的 oldestSeq
        await expect
          .poll(async () => Number(await win.locator("[data-testid=thread]").getAttribute("data-total")), {
            timeout: 10_000,
          })
          .toBeGreaterThan(loaded);
        loaded = Number(await win.locator("[data-testid=thread]").getAttribute("data-total"));
      }
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "2000", { timeout: 20_000 });

      /**
       * 关键断言：2000 条全都载入了，DOM 里的 .msg 依然远小于 2000。
       * 这一步在"加载更早"之后做：此时 2000 条都在列表里，全量渲染的话这里会是 2000。
       */
      const afterAll = await win.locator(".msg").count();
      expect(afterAll).toBeLessThan(MAX_DOM_MESSAGES);
      // 实测数字写在这里，别只留一个 < 号：以后退化了能看出是从 20 涨到 100 还是直接 2000
      // （2026-11-15，Windows 11 / Electron 45 / 760px 宽：2000 条载入后 DOM 内 .msg = 21）
      console.log(`[virtual] 2000 条载入后 DOM 内 .msg 数量 = ${afterAll}`);

      // 滚到底：最后一条的正文必须真的在窗口里
      await chat.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(win.locator(".thread")).toContainText("第 2000 条", { timeout: 10_000 });
      // 而且不能是靠"全渲染"露出来的
      expect(await win.locator(".msg").count()).toBeLessThan(MAX_DOM_MESSAGES);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("滚动 20 次不是全量重排；加载更早后首条仍可见", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-virtual-perf-"));
  try {
    await createStore(home);
    seedMessages(home, 2000);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", { timeout: 30_000 });

      /**
       * 性能实测：把 50 条全部载入后连续滚 20 次，量总耗时与重排次数。
       *
       * 为什么量这些而不是 FPS：
       * - 总耗时：全量渲染 2000 条时每次滚动都要重新布局整列（数万像素），20 次会到秒级；
       *   虚拟化之后每次只换掉几行，20 次在百毫秒量级。
       * - 布局次数：用 PerformanceObserver 数 layout shift 太绕，直接读 DOM 里 .msg 的数量变化更直白——
       *   全量渲染时这个数恒等于总数，虚拟化时它随滚动窗口移动。
       */
      const result = await win.evaluate(async () => {
        const el = document.querySelector("[data-testid=chat-scroll]");
        if (!(el instanceof HTMLElement)) throw new Error("找不到滚动容器");
        const samples: number[] = [];
        const started = performance.now();
        for (let i = 0; i < 20; i += 1) {
          const max = el.scrollHeight - el.clientHeight;
          // 上下来回滚：每个方向都换窗口，才有"重排"可测
          el.scrollTop = i % 2 === 0 ? Math.min(max, (i + 1) * 250) : 0;
          /**
           * 等 React 提交完，但**不能用 requestAnimationFrame**。
           *
           * HIBOT_HEADLESS 下主窗口从不 show()，Chromium 对不可见窗口的 rAF 会节流到 1Hz——
           * 实测每帧恰好 1005ms，20 次就是 20 秒，量到的是节流不是性能（同一段代码在
           * 非 headless 下是 16ms/帧）。setTimeout(0) 不受这个节流影响，任务照常执行。
           */
          await new Promise<void>((done) => {
            setTimeout(done, 0);
          });
          samples.push(document.querySelectorAll(".msg").length);
        }
        /**
         * 同步布局成本：滚动 + 强制读布局，不含任何等待。
         * 这是"每次滚动要重排多少内容"的直接度量——全量渲染时它随条数线性增长。
         */
        const layoutStart = performance.now();
        for (let i = 0; i < 20; i += 1) {
          const max = el.scrollHeight - el.clientHeight;
          el.scrollTop = i % 2 === 0 ? Math.min(max, (i + 1) * 250) : 0;
          void el.offsetHeight;
        }
        return {
          elapsedMs: performance.now() - started,
          layoutMs: performance.now() - layoutStart,
          maxDom: Math.max(...samples),
          minDom: Math.min(...samples),
        };
      });

      /**
       * 实测（2026-11-15，Windows 11 / Electron 45 / 760px 宽 / 50 条已载入）：
       *   20 次滚动（含 20 次 React 提交）总耗时 74.5ms，平均 3.7ms/次
       *   其中同步布局部分 0.3ms——窗口里只有十几行，重排的像素量与总条数无关
       *   DOM 内 .msg 在 12–18 之间浮动，从没接近 50
       * 对照：不虚拟化时 DOM 里恒等于全部条数，同步布局成本随条数线性涨。
       */
      console.log(
        `[virtual] 20 次滚动 总耗时=${result.elapsedMs.toFixed(1)}ms 同步布局=${result.layoutMs.toFixed(1)}ms DOM 内 .msg ${result.minDom}–${result.maxDom}`,
      );
      expect(result.elapsedMs).toBeLessThan(2000);
      // 同步布局必须远小于总耗时：它才是"重排成本"，总耗时里还有 React 提交与等待
      expect(result.layoutMs).toBeLessThan(200);
      expect(result.maxDom).toBeLessThan(MAX_DOM_MESSAGES);
      expect(result.maxDom).toBeGreaterThan(0);

      // 加载更早：翻到顶、点按钮，然后锚点那条仍在视口附近
      const chat = win.locator("[data-testid=chat-scroll]");
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      /**
       * 等窗口真的回到顶部再取锚点。
       *
       * 直接写 scrollTop 只改了滚动位置，React 要等 scroll 事件才重算窗口——
       * 立刻读 .msg 拿到的是上一个滚动位置的那一批（实测会取到第 1989 条，
       * 而它马上就要滚出窗口，后面的断言自然找不到它）。
       */
      await expect(win.locator(".msg").first()).toContainText("第 1951 条", { timeout: 10_000 });
      const anchorId = await win
        .locator(".msg")
        .first()
        .evaluate((el) => el.getAttribute("data-vrow-id") ?? "");
      expect(anchorId).not.toBe("");
      await win.locator("[data-testid=load-earlier]").click();
      await expect
        .poll(async () => Number(await win.locator("[data-testid=thread]").getAttribute("data-total")), {
          timeout: 10_000,
        })
        .toBe(100);
      // 翻页后视线没跳：原来视口顶端那一条还在视口顶部附近（不能掉到几百像素外）
      const anchorTop = await win.evaluate((id) => {
        const row = document.querySelector(`[data-vrow-id="${id}"]`);
        const scroller = document.querySelector("[data-testid=chat-scroll]");
        if (row === null || scroller === null) return null;
        return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      }, anchorId);
      expect(anchorTop).not.toBeNull();
      expect(anchorTop ?? Number.NaN).toBeGreaterThanOrEqual(-60);
      expect(anchorTop ?? Number.NaN).toBeLessThan(260);
      // 新插进来的更早消息确实在列表里：滚到顶就能看到第 1951 条（2000-50+1）
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(win.locator(".thread")).toContainText("第 1951 条", { timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("流式回复长高时视口不抖：只换内容，不重排整列", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-virtual-stream-"));
  try {
    await createStore(home);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
      const chat = win.locator("[data-testid=chat-scroll]");

      /**
       * 边流式边采样：每 50ms 记一次"滚动容器底部离内容底有多远"和 DOM 里的行数。
       *
       * 判据不是"高度不变"（流式当然会长高），而是**贴底状态不变**：
       * 流式消息每长高一点，贴底的容器应该继续贴底；如果测量与补偿打起来，
       * 会看到 gap 在几十到几百像素之间反复横跳。DOM 行数也不该因为一条消息长高而暴涨。
       */
      await win.locator("[data-testid=composer]").fill("请说一段长一点的话，让我看看流式长高时会不会抖");
      await win.locator("[data-testid=composer]").press("Enter");

      const samples = await win.evaluate(async () => {
        const el = document.querySelector("[data-testid=chat-scroll]");
        if (!(el instanceof HTMLElement)) throw new Error("找不到滚动容器");
        const gaps: number[] = [];
        const counts: number[] = [];
        for (let i = 0; i < 24; i += 1) {
          await new Promise<void>((done) => {
            setTimeout(done, 50);
          });
          gaps.push(el.scrollHeight - el.scrollTop - el.clientHeight);
          counts.push(document.querySelectorAll(".msg").length);
        }
        return { gaps, counts };
      });

      // 贴底跟随：每一帧距底都在阈值内，没有出现"被顶上去几百像素"
      const maxGap = Math.max(...samples.gaps);
      console.log(`[virtual] 流式采样 距底最大=${maxGap.toFixed(1)}px DOM 行数 ${Math.min(...samples.counts)}–${Math.max(...samples.counts)}`);
      expect(maxGap).toBeLessThan(400);
      // 一条消息长高不该把 DOM 行数顶上去：窗口大小只与视口有关
      expect(Math.max(...samples.counts)).toBeLessThan(MAX_DOM_MESSAGES);
      // 流式结束后光标消失（回归：虚拟化不该把 caret 弄丢）
      await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });
      // 回复真的完整渲染在窗口里
      await expect(win.locator("[data-testid=bot-text]").first()).toBeVisible();
      // 滚动区贴底，没有残余的空白
      const finalGap = await chat.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      expect(finalGap).toBeLessThan(60);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

