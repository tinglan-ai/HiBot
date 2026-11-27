import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 消息列表虚拟滚动的真机验收（HIB-055 / HIB-109 的核心）。
 *
 * 上万条消息没法靠 UI 一条条发，所以先在 HIBOT_HOME 里让应用建好库，关闭后用 node:sqlite
 * 直接插——这是宿主的真实库结构（迁移已跑过），不是桩数据。
 *
 * 为什么必须真机而不是单测：computeWindow 的边界已经由 `virtual-window.spec.ts` 钉死了，
 * 这里要验的是"它真的接到了滚动容器上"——DOM 里只剩几十个 .msg、滚到底能看到最后一条、
 * 加载更早后视线不跳、10k 条滚动不掉帧、读屏能拿到全量位置、键盘能走完整个会话。
 * 这些只有真浏览器能回答。
 *
 * **实测数字（2026-11-15，Windows 11 / Electron 45 / 1280×820 窗口）**
 *
 * | 场景 | 实测 |
 * | --- | --- |
 * | 2000 条全部载入后 DOM 内 `.msg` | 19 |
 * | 20 次来回滚动总耗时 / 同步布局 | 80.2ms / 0.2ms |
 * | 流式长高采样 24 次距底最大 | 0.0px |
 * | 10k 条全部载入后 DOM 内 `.msg` | 19 |
 * | 10k 条滚动 3 秒 | 442 帧 / 441 个间隔，平均 6.80ms，p95 6.20ms，最长 279.7ms |
 * | 10k 条掉帧（帧间隔 > 32ms） | 2/441 = **0.45%** |
 * | 10k 条滚动中 DOM 内 `.msg` | 17–21 |
 *
 * 阈值怎么定的：掉帧上限取 **5%**（32ms 是 30fps 的线）。实测 0.45% 距离它有十倍余量，
 * 它守的是"别退化到几十个百分点"，不是宣称"已经 60fps"——headless 下没有 vsync 也没有
 * GPU 合成，帧间隔本身就在 5–7ms 抖动，把阈值压到 2%（文档里带 GPU 前台的口径）
 * 等于在量抖动。最长帧（279.7ms）**不断言**：它是首帧，窗口从 50 条切到 10k 条后的
 * 第一次布局 + 高度表重建，不是稳态。
 */

/** 窗口内应该挂多少个 .msg；overscan 6 + 视口约 10 行，留足余量给超高行。10k 条时实测 17–21 */
const MAX_DOM_MESSAGES = 120;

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
    // user-data-dir 由 launch.ts 统一给：并行跑的兄弟 worktree 共用 Electron 默认缓存目录，
    // 抢同一个 disk cache 时启动直接 ECONNRESET（实测过）。HIBOT_HOME 管宿主数据，那个管 Chromium。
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
    db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(`${total} 条`, session.id);

    /**
     * 两条 INSERT 的语句对象提到循环外。
     *
     * 10k 条就是 20k 次执行：每次现 prepare 一次要重新解析 SQL，实测比复用慢一个数量级，
     * 整个种子阶段会从几秒变成几十秒（E2E 的 60s 默认超时就是这么爆掉的）。
     */
    const insertMessage = db.prepare(
      "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
    );
    const insertPart = db.prepare(
      "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
    );

    const now = Date.now();
    // 整个种子阶段一个事务：逐条自动提交时每条都要 fsync，10k 条要几分钟
    db.exec("BEGIN");
    try {
      for (let i = 1; i <= total; i += 1) {
        const id = `seed-${String(i).padStart(5, "0")}`;
        insertMessage.run(id, session.id, i % 2 === 1 ? "user" : "assistant", i, i % 2 === 0 ? "default" : null, now + i);
        // 每 37 条来一条超长的：几百字 + 换行，真实高度是估算值的十倍以上
        const body =
          i % 37 === 0
            ? `第 ${i} 条：${"这是一段很长的正文，用来验证超长单条不会把虚拟窗口算坏。".repeat(12)}\n\n${"第二段继续拉长高度。".repeat(8)}`
            : `第 ${i} 条：这是一段用来验证虚拟滚动的正文。`;
        insertPart.run(`part-${id}`, id, body, now + i);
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

/** 当前已载入的总条数（虚拟化之后 DOM 里只有窗口那几十个，不能数 .msg） */
async function loadedTotal(win: Page): Promise<number> {
  return Number(await win.locator("[data-testid=thread]").getAttribute("data-total"));
}

/**
 * 一路点「加载更早」直到 total 条全部进内存。
 *
 * 每页 50 条，10k 条要 200 次往返——所以调用方的 setTimeout 必须给够，
 * 而且每次点击后都要等 data-total 真的涨上去：不等的话下一次点击读到的是
 * 还没更新的 oldestSeq，会重复拉同一页，循环看起来"卡住"。
 */
async function loadAll(win: Page, total: number): Promise<void> {
  const chat = win.locator("[data-testid=chat-scroll]");
  let loaded = await loadedTotal(win);
  while (loaded < total) {
    await chat.evaluate((el) => {
      el.scrollTop = 0;
    });
    await win.locator("[data-testid=load-earlier]").click();
    await expect.poll(() => loadedTotal(win), { timeout: 20_000 }).toBeGreaterThan(loaded);
    loaded = await loadedTotal(win);
  }
  expect(loaded).toBe(total);
}

/**
 * 打开 CDP 的屏幕录制，只为**解除 rAF 节流**。
 *
 * HIBOT_HEADLESS 下主窗口从不 show()，Chromium 对不可见窗口的 rAF 会节流到 1Hz
 * （实测每帧恰好 1005ms）——不处理的话量到的是节流而不是性能。
 * 实测：Page.startScreencast 会让合成器按正常节奏出帧（1000ms 内 109 帧、平均 5.56ms），
 * 比 showInactive() 好在不会把窗口弹到用户脸上（E2E 可能与人在用电脑同时进行）。
 * 截帧尺寸压到 100px、质量 10：我们只要它"在出帧"，不要画面。
 */
async function unthrottleFrames(win: Page): Promise<void> {
  const cdp = await win.context().newCDPSession(win);
  await cdp.send("Page.enable");
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 10, maxWidth: 100, maxHeight: 100 });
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
        /** 每次"滚动 + 等一次提交"的耗时。看中位数而不是总和，是为了把环境节流识别出来 */
        const perStep: number[] = [];
        const started = performance.now();
        for (let i = 0; i < 20; i += 1) {
          const stepStart = performance.now();
          const max = el.scrollHeight - el.clientHeight;
          // 上下来回滚：每个方向都换窗口，才有"重排"可测
          el.scrollTop = i % 2 === 0 ? Math.min(max, (i + 1) * 250) : 0;
          /**
           * 等 React 提交完，但**不能用 requestAnimationFrame**。
           *
           * HIBOT_HEADLESS 下主窗口从不 show()，Chromium 对不可见窗口的 rAF 会节流到 1Hz——
           * 实测每帧恰好 1005ms，20 次就是 20 秒，量到的是节流不是性能（同一段代码在
           * 非 headless 下是 16ms/帧）。setTimeout(0) 在"窗口不可见"时不受这个节流影响。
           *
           * 但**机器空闲/锁屏时**另一种节流会生效（页面被判 hidden，定时器钳到 1s）：
           * 一次 30 分钟的整跑里出现过 855ms/次、总和 17 秒的红。所以下面把每步耗时也带出去，
           * 由用例判断"这是节流还是真的慢"。
           */
          await new Promise<void>((done) => {
            setTimeout(done, 0);
          });
          perStep.push(performance.now() - stepStart);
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
        const sorted = perStep.toSorted((a, b) => a - b);
        return {
          elapsedMs: performance.now() - started,
          layoutMs: performance.now() - layoutStart,
          stepMedianMs: sorted[Math.floor(sorted.length / 2)] ?? 0,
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
        `[virtual] 20 次滚动 总耗时=${result.elapsedMs.toFixed(1)}ms 每步中位=${result.stepMedianMs.toFixed(1)}ms 同步布局=${result.layoutMs.toFixed(1)}ms DOM 内 .msg ${result.minDom}–${result.maxDom}`,
      );
      /*
       * 每步中位数 > 500ms = 页面被判 hidden 后的定时器节流（Chromium 钳到 1s），
       * 这时总耗时量的是机器状态，不是我们的渲染。真回归长不到这个量级：
       * 虚拟化之后每步 3–4ms，节流时 850ms 上下，中间没有过渡带。
       *
       * 仍然保留下面两条永远成立的断言（同步布局、DOM 行数），并且节流时不静默通过——
       * 打一行日志说明它被跳过了，免得以后有人以为这里测过。
       */
      const throttled = result.stepMedianMs > 500;
      if (throttled) {
        console.log("[virtual] 环境把定时器钳到 1Hz（页面不可见），本次跳过总耗时断言");
      } else {
        expect(result.elapsedMs).toBeLessThan(2000);
      }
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



/**
 * 10k 条的帧率基准（债务表里欠的那一笔）。
 *
 * 为什么之前一直没做：10k 条要翻 200 页（每页 50 条），单是载入就够 E2E 的默认超时爆几次；
 * 而且 headless 下 rAF 被节流到 1Hz，量不出帧率（见 unthrottleFrames 的说明）。
 * 这两条障碍都在这里解决：种子数据用事务批量插，帧率用 CDP 屏幕录制解掉节流后再量。
 *
 * 判据不用"60fps"这种理想值：headless + 软件合成的环境下没有 vsync，
 * 帧间隔本身就在 5–7ms 抖动，写 16.7ms 的阈值等于在量抖动而不是量我们的代码。
 * 这里量的是**掉帧比例**（帧间隔 > 32ms，即 30fps 的线）——它才是"卡不卡"的直接指标。
 */
test("10k 条消息：连续滚动 3 秒，DOM 行数受控且掉帧比例低", async () => {
  // 10k 条 = 200 页，每页一次网络往返；再加上 3 秒滚动采样。
  // 900 秒而不是 600：这条的耗时几乎全在「载入 200 页」上（每页 50 条要 React 重渲染 +
  // 重算高度），与滚动帧率无关；机器慢一点就会从「9 分钟跑完」滑到「10 分钟超时」，
  // 而超时的那次量不到任何帧率数据，等于白跑。真实的退化由掉帧比例断言守住。
  test.setTimeout(900_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-virtual-10k-"));
  try {
    await createStore(home);
    seedMessages(home, 10_000);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", { timeout: 30_000 });
      await loadAll(win, 10_000);

      // 10k 条全部在内存里：全量渲染的话 DOM 里会是 10000 个 .msg
      const domAfterLoad = await win.locator(".msg").count();
      expect(domAfterLoad).toBeLessThan(MAX_DOM_MESSAGES);
      console.log(`[virtual-10k] 10k 条载入后 DOM 内 .msg 数量 = ${domAfterLoad}`);

      await unthrottleFrames(win);

      /**
       * 连续滚动 3 秒，逐帧记时间戳。
       *
       * 用 rAF 而不是 setInterval：要量的就是"屏幕上一帧画出来到下一帧画出来"的间隔。
       * 每帧推进的位移按视口高度的 1/3 取，来回折返——向上、向下都经过，
       * 两个方向的窗口计算与测量补偿都会被触发（只往一个方向滚会漏掉一半代码）。
       */
      const sample = await win.evaluate(async () => {
        const el = document.querySelector("[data-testid=chat-scroll]");
        if (!(el instanceof HTMLElement)) throw new Error("找不到滚动容器");
        const frames: number[] = [];
        const counts: number[] = [];
        const step = Math.max(120, Math.round(el.clientHeight / 3));
        let direction = 1;
        const started = performance.now();
        await new Promise<void>((done) => {
          const tick = (): void => {
            const now = performance.now();
            frames.push(now);
            counts.push(document.querySelectorAll(".msg").length);
            const max = el.scrollHeight - el.clientHeight;
            let next = el.scrollTop + step * direction;
            if (next >= max) {
              next = max;
              direction = -1;
            } else if (next <= 0) {
              next = 0;
              direction = 1;
            }
            el.scrollTop = next;
            if (now - started > 3000) done();
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        const gaps = frames.slice(1).map((t, i) => t - (frames[i] ?? t));
        const sorted = gaps.toSorted((a, b) => a - b);
        const total = gaps.reduce((a, b) => a + b, 0);
        return {
          frames: frames.length,
          gapCount: gaps.length,
          avgGap: gaps.length === 0 ? 0 : total / gaps.length,
          maxGap: gaps.length === 0 ? 0 : Math.max(...gaps),
          p95Gap: sorted.length === 0 ? 0 : (sorted[Math.floor(sorted.length * 0.95)] ?? 0),
          // 掉帧口径：帧间隔 > 32ms（30fps 的线）
          dropped: gaps.filter((gap) => gap > 32).length,
          domMin: Math.min(...counts),
          domMax: Math.max(...counts),
          elapsed: frames.length < 2 ? 0 : (frames[frames.length - 1] ?? 0) - (frames[0] ?? 0),
        };
      });

      const dropRate = sample.gapCount === 0 ? 1 : sample.dropped / sample.gapCount;
      console.log(
        `[virtual-10k] 滚动 ${(sample.elapsed / 1000).toFixed(2)}s 共 ${sample.frames} 帧（${sample.gapCount} 个间隔）` +
          ` 平均帧间隔=${sample.avgGap.toFixed(2)}ms p95=${sample.p95Gap.toFixed(2)}ms 最长帧=${sample.maxGap.toFixed(2)}ms` +
          ` 掉帧(>32ms)=${sample.dropped}/${sample.gapCount}=${(dropRate * 100).toFixed(2)}%` +
          ` DOM 内 .msg ${sample.domMin}–${sample.domMax}`,
      );

      // 真的滚起来了，不是没采到样本
      expect(sample.frames).toBeGreaterThan(30);
      expect(sample.elapsed).toBeGreaterThan(2500);
      // 虚拟化仍然成立：10k 条在内存里，DOM 只有窗口那几十个
      expect(sample.domMax).toBeLessThan(MAX_DOM_MESSAGES);
      expect(sample.domMax).toBeGreaterThan(0);
      /**
       * 掉帧比例阈值见文件头的实测记录。
       * 这一条是"性能不许退化"的护栏，不是"必须 60fps"的宣称。
       */
      expect(dropRate).toBeLessThan(0.05);

      // 滚到底还能看到最后一条（10k 条里的第 10000 条）
      await win.locator("[data-testid=chat-scroll]").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(win.locator(".thread")).toContainText("第 10000 条", { timeout: 15_000 });
      expect(await win.locator(".msg").count()).toBeLessThan(MAX_DOM_MESSAGES);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

/**
 * aria 完整性：posinset 必须基于**全量**消息位置，不是窗口内位置。
 *
 * 这条以前是空的：MessageRow 确实输出了 aria-posinset，但列表容器是 <ul role="log">，
 * Chromium 在非 list 容器里的 <li> 会映射成 role="none" 并从无障碍树里剔除
 * （实测 CDP AX 树里每个 .msg 都是 role=none / ignored=true），
 * 属性挂在一个不存在的节点上——读屏什么都读不到。
 * 修法是给每行显式 role="article"（支持 posinset/setsize）。
 *
 * 断言分两层：
 * 1) DOM 属性：posinset 是 1-based、等于"这条在全部已载入消息里的下标 + 1"，setsize 等于总条数；
 * 2) 无障碍树：这些行真的在树里（role=article，不是 none/ignored）。
 */
test("aria：虚拟窗口内的行报的是全量位置，且真的进了无障碍树", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-virtual-aria-"));
  try {
    await createStore(home);
    seedMessages(home, 300);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", { timeout: 30_000 });
      await loadAll(win, 300);

      // 滚到中间：窗口不再从下标 0 开始，才能验出"全量位置"与"窗口内位置"的区别
      await win.locator("[data-testid=chat-scroll]").evaluate((el) => {
        el.scrollTop = el.scrollHeight / 2;
      });
      // 等窗口真的换了（否则读到的是上一批行）
      await expect
        .poll(async () => win.locator(".msg").first().getAttribute("aria-posinset"), { timeout: 10_000 })
        .not.toBe("1");

      const rows = await win.evaluate(() => {
        const total = Number(document.querySelector("[data-testid=thread]")?.getAttribute("data-total") ?? "0");
        const nodes = Array.from(document.querySelectorAll(".msg"));
        return {
          total,
          // data-vrow-id 是 seed-00042 这种，能直接反推出这条在种子数据里的序号
          rows: nodes.map((el) => ({
            id: el.getAttribute("data-vrow-id") ?? "",
            posinset: Number(el.getAttribute("aria-posinset")),
            setsize: Number(el.getAttribute("aria-setsize")),
            role: el.getAttribute("role"),
          })),
          padCount: document.querySelectorAll(".thread__pad").length,
          padHidden: Array.from(document.querySelectorAll(".thread__pad")).every(
            (el) => el.getAttribute("aria-hidden") === "true",
          ),
          threadRole: document.querySelector("[data-testid=thread]")?.getAttribute("role") ?? "",
          live: document.querySelector("[data-testid=thread]")?.getAttribute("aria-live") ?? "",
        };
      });

      expect(rows.threadRole).toBe("log");
      expect(rows.live).toBe("polite");
      // 上下两个占位块都在，且都对读屏隐藏（它们不是内容）
      expect(rows.padCount).toBe(2);
      expect(rows.padHidden).toBe(true);
      expect(rows.rows.length).toBeGreaterThan(0);
      expect(rows.rows.length).toBeLessThan(MAX_DOM_MESSAGES);

      for (const row of rows.rows) {
        // setsize 是全量条数，不是窗口大小
        expect(row.setsize).toBe(rows.total);
        expect(row.setsize).toBe(300);
        // posinset 是 1-based，且必须与这条消息在**全部**消息里的位置一致
        const seeded = /^seed-(\d+)$/.exec(row.id);
        expect(seeded, `意外的 data-vrow-id: ${row.id}`).not.toBeNull();
        expect(row.posinset).toBe(Number(seeded?.[1]));
        expect(row.posinset).toBeGreaterThanOrEqual(1);
        expect(row.posinset).toBeLessThanOrEqual(rows.total);
        // 修复点：显式 role=article，否则 <li> 在 role=log 下会被剔出无障碍树
        expect(row.role).toBe("article");
      }
      // 窗口确实不在列表开头（否则这条断言没验到"全量位置"）
      expect(rows.rows[0]?.posinset ?? 0).toBeGreaterThan(1);

      /**
       * 无障碍树层：用 CDP 看这些行是否真的存在。
       *
       * 只断言"存在且 role 对"，不断言 posinset 的数值——实测这个 Chromium 的
       * AX 序列化连 aria-valuenow 都不输出（见 e2e 里的探针记录），
       * 拿不到就不硬编一个查不到的东西；数值由上面的 DOM 层断言保证。
       */
      const cdp = await win.context().newCDPSession(win);
      await cdp.send("Accessibility.enable");
      const { nodes } = await cdp.send("Accessibility.getFullAXTree", { depth: -1 });
      const articles = nodes.filter((node) => node.role?.value === "article");
      expect(articles.length).toBe(rows.rows.length);
      // 列表容器本身是 role=log 且是 live 区
      const logs = nodes.filter((node) => node.role?.value === "log");
      expect(logs.length).toBe(1);
      expect((logs[0]?.childIds ?? []).length).toBe(rows.rows.length);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

/**
 * 键盘可达：虚拟化之后，屏外的消息根本不在 DOM 里，
 * 浏览器的原生 Home/End 只能到**已渲染**的那几十行——键盘用户没法走完整个会话。
 * Ctrl+Home / Ctrl+End 把"头/尾"映射到列表首尾；「加载更早」「回到最新」本身是 button，Tab 可达。
 */
test("键盘：Ctrl+Home / Ctrl+End 能到首尾，加载更早与回到最新可 Tab", async () => {
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-virtual-keys-"));
  try {
    await createStore(home);
    seedMessages(home, 300);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", { timeout: 30_000 });
      const chat = win.locator("[data-testid=chat-scroll]");

      /**
       * 「加载更早」的键盘可达性必须在**还有更多历史**时验。
       *
       * 全部载入之后 hasMore 变成 false，这个按钮按设计会消失（留一个点了没反应的入口更糟），
       * 所以先验它，再 loadAll。
       */
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      const earlier = win.locator("[data-testid=load-earlier]");
      await expect(earlier).toBeVisible();
      await earlier.focus();
      expect(await earlier.evaluate((el) => el === document.activeElement)).toBe(true);
      // 可聚焦之外还要能用键盘触发：按回车真的拉回一页
      const before = await loadedTotal(win);
      await win.keyboard.press("Enter");
      await expect.poll(() => loadedTotal(win), { timeout: 20_000 }).toBeGreaterThan(before);

      // 剩下的历史一次载完，后面验 Ctrl+Home/End 才有"首尾"可言
      await loadAll(win, 300);

      // 先滚到中间，两个方向都有得走
      await chat.evaluate((el) => {
        el.scrollTop = Math.round(el.scrollHeight / 2);
      });
      await expect.poll(async () => chat.evaluate((el) => el.scrollTop), { timeout: 10_000 }).toBeGreaterThan(0);

      /**
       * 按键前先把焦点移出输入框。
       *
       * 焦点在 textarea 里时 Ctrl+Home/End 是"光标到开头/结尾"，是编辑草稿要用的原生行为，
       * 我们的处理里明确放行了它（见 App.tsx 的 !context.editable 分支）。
       * 这里点一下消息区，模拟"用户在看历史、手不在输入框里"。
       */
      await win.locator(".thread").click({ position: { x: 5, y: 5 } });
      await win.keyboard.press("Control+Home");
      await expect.poll(async () => chat.evaluate((el) => el.scrollTop), { timeout: 10_000 }).toBe(0);
      // 顶部真的是第 1 条（300 条全载入了），不是"已渲染那几十条的开头"
      await expect(win.locator(".thread")).toContainText("第 1 条：");
      await expect(win.locator(".msg").first()).toHaveAttribute("aria-posinset", "1");

      await win.keyboard.press("Control+End");
      await expect
        .poll(async () => chat.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10_000 })
        .toBeLessThan(5);
      await expect(win.locator(".thread")).toContainText("第 300 条");

      /**
       * 输入框里放行原生行为：Ctrl+Home 不该把滚动位置拽到顶。
       * 这条是"别为了加功能把正在打字的人弄乱"的回归护栏。
       */
      await win.locator("[data-testid=composer]").fill("草稿");
      await win.locator("[data-testid=composer]").focus();
      await win.keyboard.press("Control+Home");
      await win.waitForTimeout(200);
      // 焦点在输入框时按键被放行，滚动位置不变（仍在底部）
      expect(await chat.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(5);
      await win.locator("[data-testid=composer]").fill("");

      // 上翻时出现「回到最新」，同样可聚焦、可用键盘触发
      await chat.evaluate((el) => {
        el.scrollTop = 0;
      });
      const jump = win.locator("[data-testid=back-to-latest]");
      await expect(jump).toBeVisible({ timeout: 10_000 });
      await jump.focus();
      expect(await jump.evaluate((el) => el === document.activeElement)).toBe(true);
      await win.keyboard.press("Enter");
      await expect
        .poll(async () => chat.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), { timeout: 10_000 })
        .toBeLessThan(60);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
