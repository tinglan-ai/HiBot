import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/** Windows 上 Electron 刚退出时文件可能还被占着；收尾失败不该把一条已通过的用例判红 */
function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* 交给系统清理 */
  }
}

/**
 * 消息流的视觉与悬停操作（M2-HIB-115 / 117）。
 *
 * 这里钉的是"用户一眼或一下就会碰到"的东西：超长回复默认折起来、鼠标移上去能复制、
 * 我发的和它回的分列左右、群聊里每条回复各自署名。
 * 纯观感（配色、间距的具体数值）不写成断言——那种断言一旦调版式就得跟着改，
 * 而它并不能说明界面更好看；能说明问题的部分都在下面。
 */
async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-message-ui-"))) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return {
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async newBot(name: string): Promise<void> {
        await win.locator("[data-testid=bot-new]").click();
        await win.locator("[data-testid=bot-name]").fill(name);
        await win.locator("[data-testid=bot-save]").click();
        await expect(win.locator("[data-testid=current-bot]")).toContainText(name, {
          timeout: 10_000,
        });
      },
      async openSessions(): Promise<void> {
        await win.locator("[data-testid=open-sessions]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      },
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    cleanup(home);
    throw error;
  }
}

/** 元素里的文本，按码点数——断言折叠长度时必须和界面用同一把尺 */
async function codePointLength(page: Page, selector: string): Promise<number> {
  return await page.locator(selector).first().evaluate((el) => Array.from(el.textContent ?? "").length);
}

test("三千字的回复默认折叠，点「展开全文」后全文可见，再点能收起", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    /*
     * 1200 字的折叠边界上正好压着一个 emoji（它占两个 UTF-16 单元）：
     * 按 length 切会把代理对劈成半个字符，界面上留下一个替换符。
     * 这条用例就是来钉"按码点切"的——边界没错开的话它反而抓不到这个 bug。
     */
    const original = "长".repeat(1199) + "🙂" + "续".repeat(1800);
    await session.say(original);

    const row = win.locator(".msg--user").first();
    const body = row.locator("[data-testid=user-text]");
    const fold = row.locator("[data-testid=msg-fold]");

    await expect(body).toBeVisible({ timeout: 20_000 });
    // 按钮上要写清"展开能看到多少"：只写"展开全文"，用户没法判断值不值得点
    await expect(fold).toHaveText("展开全文（共 3000 字）");

    const folded = await body.evaluate((el) => el.textContent ?? "");
    expect(Array.from(folded).length).toBe(1200);
    expect(folded).toBe("长".repeat(1199) + "🙂");

    await fold.click();
    await expect(fold).toHaveText("收起");
    const full = await body.evaluate((el) => el.textContent ?? "");
    expect(full).toBe(original);

    await fold.click();
    await expect(fold).toHaveText("展开全文（共 3000 字）");
    expect(await codePointLength(win, ".msg--user [data-testid=user-text]")).toBe(1200);
  } finally {
    await session.close();
  }
});

test("复制按钮平时不出现：聚焦或悬停才显形，点完变「已复制」再自己收回", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.say("把这句复制走");

    const row = win.locator(".msg--bot").first();
    await expect(row.locator("[data-testid=bot-text]")).toBeVisible({ timeout: 20_000 });
    const copy = row.locator("[data-testid=msg-copy]");

    /*
     * 剪贴板本身由 lib/clipboard.spec.ts 覆盖，这里换掉写入通道：
     * HIBOT_HEADLESS=1 时窗口从不 show()，Chromium 会以 "Document is not focused"
     * 拒绝 navigator.clipboard，那样这条用例验的就成了操作系统的焦点策略。
     * 换掉之后能验的恰好是我们负责的部分——复制到剪贴板的到底是不是这条消息的正文。
     */
    await win.evaluate(() => {
      const box = window as unknown as { __copied?: string | null };
      box.__copied = null;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            box.__copied = text;
          },
        },
      });
    });

    // 平时不露脸：它读屏里还在（可 Tab 到），只是不占视觉
    await expect(copy).toHaveCSS("opacity", "0");

    // 键盘路径：Tab 到它时必须显形，否则键盘用户面对一个看不见的按钮
    await copy.focus();
    await expect(copy).toHaveCSS("opacity", "1");
    await copy.blur();
    await expect(copy).toHaveCSS("opacity", "0");

    await row.hover();
    await expect(copy).toHaveCSS("opacity", "1");
    await copy.click();

    // mock 的回显是「收到：<用户那句话>」，所以这里同时验证了"复制的是这条消息，不是整段对话"
    await expect(copy).toHaveText(/^已复制$/);
    expect(
      await win.evaluate(() => (window as unknown as { __copied?: string | null }).__copied ?? null),
    ).toBe("收到：把这句复制走");

    // 1.5 秒后自己收回，不然下次点它会让人以为没生效
    await expect(copy).toHaveText(/^复制$/, { timeout: 5_000 });
  } finally {
    await session.close();
  }
});

test("我发的靠右、它回的靠左，两边的容器类名不同", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.say("左边是你，右边是我");

    const userRow = win.locator(".msg--user").first();
    const botRow = win.locator(".msg--bot").first();
    await expect(userRow.locator("[data-testid=user-text]")).toBeVisible({ timeout: 20_000 });
    await expect(botRow.locator("[data-testid=bot-text]")).toBeVisible({ timeout: 20_000 });

    /*
     * 直接读 boundClientRect，而不是比较计算出来的样式：谁贴左、谁贴右是布局的结果，
     * 断言结果比断言"用哪条 CSS 实现的"抗改。
     */
    const rects = await win.evaluate(() => {
      const user = document.querySelector(".msg--user [data-testid=user-text]");
      const bot = document.querySelector(".msg--bot [data-testid=bot-text]");
      const thread = document.querySelector(".thread");
      if (user === null || bot === null || thread === null) throw new Error("消息行还没渲染出来");
      const userRect = user.getBoundingClientRect();
      const botRect = bot.getBoundingClientRect();
      const threadRect = thread.getBoundingClientRect();
      return {
        user: { left: userRect.left, right: userRect.right },
        bot: { left: botRect.left, right: botRect.right },
        thread: { left: threadRect.left, right: threadRect.right },
      };
    });

    // 用户消息贴右边：右边界离消息列的右沿只剩内边距那么点
    expect(rects.user.right).toBeGreaterThan(rects.thread.right - 40);
    // Bot 回复贴左边（左侧还给头像留了一列）：左边界离消息列左沿不超过"内边距 + 头像列"
    expect(rects.bot.left).toBeLessThan(rects.thread.left + 80);
    // 两者不在一列：短句的用户气泡起点必须在 Bot 正文的右边一大截
    expect(rects.user.left).toBeGreaterThan(rects.bot.left + 200);
  } finally {
    await session.close();
  }
});

test("群聊里两条回复各自署名，署名和时间都看得见", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 当前是 HiBot，先建一个同事；群从小周的对话列表里建，勾上 HiBot
    await session.newBot("小周");
    await session.openSessions();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await session.say("周会开始");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });

    const roles = win.locator(".msg--bot .msg__role");
    await expect(roles).toHaveCount(2);
    expect((await roles.allTextContents()).map((text) => text.trim()).toSorted()).toEqual([
      "HiBot",
      "小周",
    ]);

    // 署名不能藏进悬停：两条各自的名字和 HH:mm 一直都在
    for (const role of await roles.all()) {
      await expect(role).toBeVisible();
    }
    const times = win.locator(".msg--bot .msg__time");
    await expect(times).toHaveCount(2);
    await expect(times.first()).toHaveText(/^\d{2}:\d{2}$/);
  } finally {
    await session.close();
  }
});
