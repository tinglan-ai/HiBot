import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 消息间距模型与同作者分组（上一轮记下的缺陷 4）。
 *
 * 间距以前是 `.msg` 的 margin-bottom + use-virtual-list 里的常量 THREAD_GAP，
 * 那条路只能表达"每一行都隔 20px"：ResizeObserver 的 borderBoxSize 不含 margin，
 * 模型只能假设"量到的高度 + 20"。想按"同一个人连发就紧排"改 margin 就会按行数累积漂移
 * （2000 条 × 12px），所以上一轮卡住了。这一轮把间距改成行盒子的 padding-top：
 * padding 在 borderBox 内，量到的高度**就是**推进量，间距于是可以逐行不同。
 *
 * 这里量的是那个结果：
 * - 同作者连发 → 两行之间的空隙 = 紧排的 8px，且第二行不再重复头像与名字；
 * - 换人/换角色/超过 5 分钟 → 空隙 = 松排的 20px，署名与头像都在；
 * - 跨天的第一条头上有一条日期分隔，且它属于那一行的盒子（不是独立一行）；
 * - 贴底仍然准（间距模型一旦改错，这里第一个露）。
 *
 * 为什么必须真机：这几条全是布局结果（borderBox、padding 是否真的被量到、贴底像素），
 * 纯函数单测碰不到；而 scroll-follow / virtual-scroll 那两个 spec 守的是同一套数学，
 * 把它们跑绿是这次改动的底线，本 spec 守的是新加的分组语义。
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

async function launchApp(home: string): Promise<{ app: ElectronApplication; win: Page }> {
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

/** 第一次启动：让宿主迁移建库并创建默认会话，然后关掉好插数据 */
async function createStore(home: string): Promise<void> {
  const { app, win } = await launchApp(home);
  try {
    await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
  } finally {
    await app.close();
  }
}

/**
 * 插一段"昨天的尾巴 + 今天的一小段对话"。
 *
 * 时间点全部相对**本地零点**算，而不是相对 now：日期分隔判的是日历日，
 * 用 now 减几个小时在 00:30 跑就会跨到前一天，用例会时红时绿。
 *
 * 五行分别对应四条规则：
 *   gap-1 → 昨天 23:00，列表第一条，头上有「昨天」
 *   gap-2 → 今天 00:10，用户说的，换角色 + 换天（头上是「今天」，间距松）
 *   gap-3 → 今天 00:20，Bot 回的第一句，换作者（间距松，有头像和名字）
 *   gap-4 → 今天 00:21，同一个 Bot 60 秒后又补一句（间距紧，没有头像和名字）
 *   gap-5 → 今天 00:31，隔了 10 分钟（超过 5 分钟窗口 → 又松回来）
 */
function seedThread(home: string): { botName: string } {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (session === undefined) throw new Error("第一次启动没有创建会话，没法插测试消息");
    // 用库里真实的 Bot id：作者查得到，头像与署名才渲染得出来（查不到会退化成"已归档的同事"）
    const agent = db
      .prepare("SELECT id, name FROM agents WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string; name: string } | undefined;
    if (agent === undefined) throw new Error("库里没有 Bot，没法插助手消息");

    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const t0 = midnight.getTime();
    const rows = [
      { id: "gap-1", role: "assistant", author: agent.id, at: t0 - 60 * 60_000, text: "昨天最后一句" },
      { id: "gap-2", role: "user", author: null, at: t0 + 10 * 60_000, text: "今天第一句（我说的）" },
      { id: "gap-3", role: "assistant", author: agent.id, at: t0 + 20 * 60_000, text: "换人之后的第一句" },
      { id: "gap-4", role: "assistant", author: agent.id, at: t0 + 21 * 60_000, text: "同一个人又补一句" },
      { id: "gap-5", role: "assistant", author: agent.id, at: t0 + 31 * 60_000, text: "十分钟后又说一句" },
    ];

    const insertMessage = db.prepare(
      "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
    );
    const insertPart = db.prepare(
      "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
    );
    db.exec("BEGIN");
    try {
      rows.forEach((row, index) => {
        insertMessage.run(row.id, session.id, row.role, index + 1, row.author, row.at);
        insertPart.run(`part-${row.id}`, row.id, row.text, row.at);
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { botName: agent.name };
  } finally {
    db.close();
  }
}

/** 某一行：内容区上下边 + 边框盒上下边（padding 在盒内，margin 在盒外） */
interface RowEdges {
  /** 内容区上边 = 盒顶 + padding-top */
  contentTop: number;
  /** 内容区下边 = 盒底 − padding-bottom */
  contentBottom: number;
  boxTop: number;
  boxBottom: number;
}

async function rowEdges(win: Page, id: string): Promise<RowEdges> {
  return await win.locator(`[data-vrow-id="${id}"]`).evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      contentTop: rect.top + Number.parseFloat(style.paddingTop),
      contentBottom: rect.bottom - Number.parseFloat(style.paddingBottom),
      boxTop: rect.top,
      boxBottom: rect.bottom,
    };
  });
}

/** 某一行在视口里的边框盒高度 */
async function rowHeight(win: Page, id: string): Promise<number> {
  const edges = await rowEdges(win, id);
  return edges.boxBottom - edges.boxTop;
}

/**
 * 两行之间的视觉空隙与"盒间隙"。
 *
 * 量的是**内容边**，不是边框盒边：间距就住在下一行的 padding-top 里，
 * 两个边框盒是严丝合缝挨着的（盒间隙 0）——这正是"间距做进盒子"的样子。
 * 所以视觉空隙 = 上一行 padding-bottom + 下一行 padding-top，也就是那条不变量；
 * 盒间隙一并返回，用来钉住"没有 margin 参与"（有 margin 的话它就不是 0 了）。
 */
async function gapBetween(win: Page, upper: string, lower: string): Promise<{ gap: number; boxGap: number }> {
  const a = await rowEdges(win, upper);
  const b = await rowEdges(win, lower);
  return { gap: b.contentTop - a.contentBottom, boxGap: b.boxTop - a.boxBottom };
}

/** 距滚动区底部还有多少像素：0 附近就是贴底 */
async function gapToBottom(win: Page): Promise<number> {
  return await win
    .locator("[data-testid=chat-scroll]")
    .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

test("同作者连发紧排、换人松排、日期分隔，且贴底仍然准", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-chat-gap-"));
  try {
    await createStore(home);
    seedThread(home);
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "5", { timeout: 30_000 });
      // 打开就贴底（会话恢复的默认位置），顺便保证五行都在视口里
      await win.locator("[data-testid=chat-scroll]").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(win.locator('[data-vrow-id="gap-5"]')).toBeVisible({ timeout: 10_000 });

      /**
       * 间距的**模型**：空隙来自行盒子的 padding-top，不是 margin。
       *
       * 直接读计算样式，是因为后面所有几何断言都以它为前提：
       * 一旦有人把它改回 margin，量到的 borderBox 就不含间距，虚拟滚动的推进量
       * 与真实排布差 12–20px/行——那正是上一轮卡住的地方。
       */
      const paddings = await win.evaluate(() => {
        const tightRow = document.querySelector('[data-vrow-id="gap-4"]');
        const looseRow = document.querySelector('[data-vrow-id="gap-3"]');
        return {
          tight: tightRow === null ? "missing" : getComputedStyle(tightRow).paddingTop,
          loose: looseRow === null ? "missing" : getComputedStyle(looseRow).paddingTop,
        };
      });
      expect(paddings.loose).toBe("20px");
      expect(paddings.tight).toBe("8px");
      // margin 必须是 0：还在用 margin 的话，ResizeObserver 量不到它
      expect(
        await win.locator('[data-vrow-id="gap-3"]').evaluate((el) => getComputedStyle(el).marginTop + "/" + getComputedStyle(el).marginBottom),
      ).toBe("0px/0px");

      // ① 同一 Bot 连发：空隙 < 12px
      const tight = await gapBetween(win, "gap-3", "gap-4");
      console.log(`[chat-gap] 连发空隙=${tight.gap.toFixed(1)}px 盒间隙=${tight.boxGap.toFixed(1)}px`);
      expect(tight.gap).toBeLessThan(12);
      expect(tight.gap).toBeGreaterThanOrEqual(0);
      /*
       * 盒间隙必须是"接近 0"：有 margin 参与的话它才会明显不为 0，而 margin 不进 ResizeObserver，
       * 那一行的高度就会被少算，锚点数学从根上错。
       *
       * 阈值给 1.5 而不是 0.5：Chromium 对小数行高做亚像素取整，实测会差 0.7px
       * （两次运行 0.73 / 0.68）。真用回 margin 的话这里会直接是 20，差两个数量级。
       */
      expect(Math.abs(tight.boxGap)).toBeLessThan(1.5);

      // ② 换 Bot 回复：空隙 >= 16px
      const loose = await gapBetween(win, "gap-2", "gap-3");
      console.log(`[chat-gap] 换人空隙=${loose.gap.toFixed(1)}px`);
      expect(loose.gap).toBeGreaterThanOrEqual(16);
      // 两种间距必须真的分得开，否则"分组"只是换了个数字
      expect(loose.gap - tight.gap).toBeGreaterThanOrEqual(8);

      // 超过 5 分钟又松开：时间窗不是"同一作者就一直紧排"
      const stale = await gapBetween(win, "gap-4", "gap-5");
      expect(stale.gap).toBeGreaterThanOrEqual(16);

      /*
       * ① 的后半：连发的后续行不重复署名与头像。
       * 断言的是"不呈现"而不是"用哪个类名藏起来的"——所以两种实现（不渲染 / 渲染但不可见）都算过。
       */
      await expect(win.locator('[data-vrow-id="gap-4"] .msg__role')).toHaveCount(0);
      await expect(win.locator('[data-vrow-id="gap-4"] [data-testid=bot-avatar]')).toHaveCount(0);
      // 但时间还在：默认不占视觉（opacity 0），读屏与悬停都拿得到
      const tightTime = win.locator('[data-vrow-id="gap-4"] .msg__time');
      await expect(tightTime).toHaveCount(1);
      await expect(tightTime).toHaveCSS("opacity", "0");
      /*
       * 署名只出现在"一段"的第一条：gap-1（第一条）、gap-2（换角色，署名是"你"）、
       * gap-3（换作者）、gap-5（隔了 10 分钟，重新算一段）。gap-4 没有。
       */
      await expect(win.locator(".msg__role")).toHaveCount(4);
      await expect(win.locator(".msg--cont")).toHaveCount(1);

      // 悬停这条连发消息：时间显形（动的是 opacity，行高不变，虚拟滚动不受影响）
      const heightBefore = await rowHeight(win, "gap-4");
      await win.locator('[data-vrow-id="gap-4"]').hover();
      await expect(tightTime).toHaveCSS("opacity", "1");
      expect(await rowHeight(win, "gap-4")).toBe(heightBefore);
      await win.mouse.move(0, 0);

      // 换人的那一行：署名与头像都在，且署名不藏进悬停
      await expect(win.locator('[data-vrow-id="gap-3"] .msg__role')).toBeVisible();
      await expect(win.locator('[data-vrow-id="gap-3"] [data-testid=bot-avatar]')).toHaveCount(1);

      // ③ 日期分隔：昨天 / 今天，各一条，且长在行盒子里（不是独立的 li）
      const dividers = win.locator("[data-testid=day-divider]");
      await expect(dividers).toHaveCount(2);
      const labels = (await dividers.allTextContents()).map((text) => text.trim());
      expect(labels).toEqual(["昨天", "今天"]);
      for (const label of labels) expect(label).toMatch(/^(今天|昨天|\d{4}-\d{2}-\d{2})$/);
      // 分隔确实属于紧跟着的那一行：它的祖先就是这个 .msg，高度也量在这一行里
      const dividerInside = await win
        .locator('[data-vrow-id="gap-2"] [data-testid=day-divider]')
        .evaluate((el) => el.closest(".msg")?.getAttribute("data-vrow-id") ?? "");
      expect(dividerInside).toBe("gap-2");
      // 同一天里的后续行没有分隔
      await expect(win.locator('[data-vrow-id="gap-3"] [data-testid=day-divider]')).toHaveCount(0);

      /*
       * animations: "disabled" 不是为了好看：headless 下窗口从不 show()，Chromium 不给
       * 隐藏窗口出帧，.msg 的 rise 动画会冻在第一帧（opacity 0 + translateY(4px)），
       * 截出来是一片空白。让 Playwright 把有限动画直接快进到终态，截图才代表真实观感。
       */
      await win.screenshot({ path: ".tmp/chat-gap-grouping.png", animations: "disabled" });

      /**
       * ④ 贴底回归：间距模型改错的第一个信号就在这里。
       *
       * 只有"量到的高度真的包含间距"时，贴底才停在 0：模型里的总高、真实内容总高、
       * 滚动位置三者是同一套数字。
       */
      await win.locator("[data-testid=composer]").fill("贴底还在吗");
      await win.locator("[data-testid=composer]").press("Enter");
      await expect(win.locator("[data-testid=thread]")).toContainText("收到：贴底还在吗", { timeout: 30_000 });
      await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });
      await expect.poll(() => gapToBottom(win), { timeout: 10_000 }).toBeLessThan(4);
      const bottomGap = await gapToBottom(win);
      console.log(`[chat-gap] 贴底后距底=${bottomGap.toFixed(1)}px`);
      // 贴底的人不该看到「回到最新」
      await expect(win.locator("[data-testid=back-to-latest]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

/**
 * 群聊：两只 Bot 一前一后回复 —— 分组的核心价值。
 *
 * 这是唯一无法靠插数据"造"的场景（需要真实的两条 authorAgentId 不同的助手消息，
 * 且它们相邻），所以走真实链路：建一个同事、建群、说一句，两只 Bot 各回一条。
 * 它们必须显式分开：如果按"相邻的助手消息"就紧排，用户看到的是两大段没有署名的正文。
 */
test("群聊里换一只 Bot 回复：间距松开，两只各自署名", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-chat-gap-group-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
      // 先建一个同事，再从当前 Bot 的「对话」面板里建群、把 HiBot 勾进来
      await win.locator("[data-testid=bot-new]").click();
      await win.locator("[data-testid=bot-name]").fill("小周");
      await win.locator("[data-testid=bot-save]").click();
      await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });

      await win.locator("[data-testid=open-sessions]").click();
      await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      await win.locator("[data-testid=session-new-group]").click();
      await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
      await win.locator("[data-testid=group-member]").first().check();
      await win.locator("[data-testid=group-create]").click();
      await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

      await win.locator("[data-testid=composer]").fill("周会开始");
      await win.locator("[data-testid=composer]").press("Enter");
      await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
      await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });

      const rows = win.locator(".msg--bot");
      await expect(rows).toHaveCount(2);
      // 两条都不是"连发"：谁也不该被当成上一条的续说
      await expect(win.locator(".msg--bot.msg--cont")).toHaveCount(0);

      // 两只各自署名，且都不是空的
      const names = (await win.locator(".msg--bot .msg__role").allTextContents()).map((text) => text.trim());
      expect(names.toSorted()).toEqual(["HiBot", "小周"].toSorted());
      for (const name of names) expect(name).not.toBe("");
      // 两个头像都在
      await expect(win.locator(".msg--bot [data-testid=bot-avatar]")).toHaveCount(2);

      // 换人就松排：两行之间 >= 16px
      const gap = await win.evaluate(() => {
        const bots = Array.from(document.querySelectorAll(".msg--bot"));
        const first = bots[0];
        const second = bots[1];
        if (first === undefined || second === undefined) throw new Error("群聊里应该有两行 Bot 回复");
        const a = first.getBoundingClientRect();
        const b = second.getBoundingClientRect();
        const padTop = Number.parseFloat(getComputedStyle(second).paddingTop);
        const padBottom = Number.parseFloat(getComputedStyle(first).paddingBottom);
        return { gap: b.top + padTop - (a.bottom - padBottom), boxGap: b.top - a.bottom };
      });
      console.log(`[chat-gap] 群聊换人间隙=${gap.gap.toFixed(1)}px`);
      expect(gap.gap).toBeGreaterThanOrEqual(16);
      expect(Math.abs(gap.boxGap)).toBeLessThan(0.5);
      // 而且不是靠 margin 撑的：两行的 padding-top 都按"松排"算
      expect(
        await win.locator(".msg--bot").first().evaluate((el) => getComputedStyle(el).paddingTop),
      ).toBe("20px");

      // animations 见上一条用例：隐藏窗口不出帧，rise 会冻在 opacity 0
      await win.screenshot({ path: ".tmp/chat-gap-group.png", animations: "disabled" });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
