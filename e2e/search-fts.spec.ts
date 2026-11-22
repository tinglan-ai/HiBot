import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

/** Windows 上退出后文件句柄可能残留：收尾失败不该把已通过的用例判红 */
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
 * 会话搜索的真机验收（全文索引 + 关键词高亮）。
 *
 * 为什么要动真机：命中片段的高亮区间由宿主算、由渲染器切成 <mark>，
 * 中间隔着一条 JSON 接口。单测各验一半，只有起一个真的 Electron 才能证明
 * "区间是码点下标"和"界面真的按它画出来了"这两件事对得上。
 */
/**
 * 等到"没有未完成的助手回复"。
 *
 * 为什么要直接查库：这条用例要连发三句，而界面上的"这一回合结束了"没有可靠的
 * DOM 信号——`.caret` 会在两次增量之间闪断（它在的时候才画），于是等待可能
 * 在回合中途通过，第二句就撞上"这一轮还在跑"的 409（界面会弹错误条，
 * 而用例的失败信息写着"这句没被回复"，排查方向全错）。
 *
 * `completed_at IS NULL` 是宿主写下的真值：只有回合收尾才填。用它当信号，
 * 就不再依赖任何时序假设。库是 WAL，只读打开不干扰宿主。
 */
function waitTurnsDone(home: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 30_000;
    const tick = (): void => {
      let count = 0;
      try {
        const db = new DatabaseSync(join(home, "hibot.db"), { readOnly: true });
        try {
          const row = db
            .prepare("SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND completed_at IS NULL")
            .get() as { n: number } | undefined;
          count = row?.n ?? 0;
        } finally {
          db.close();
        }
      } catch {
        // 库还没建好（第一句之前）：当作"还没完成"，下一拍再试
        count = 1;
      }
      if (count === 0) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`等了 30 秒还有 ${String(count)} 条助手回复没完成`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-search-"))) {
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
        /*
         * 先等上一回合**真的收尾**（查库的 `completed_at`，见 waitTurnsDone 的注释），
         * 再发这一句。单聊同一时刻只允许一个回合在跑，抢跑会拿到 409。
         */
        await waitTurnsDone(home);
        await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
        await win.locator("[data-testid=composer]").fill(text);
        // fill 之后的值也要确认：只等 enabled 不够，值没落地时回车等于发了句空话。
        // 但 textarea 的 DOM value 不等于 React 的 draft state：受控输入要等"发送"按钮
        // 从 disabled 变 enabled（它就是按 draft.trim() 判的），回车才会真的走 send()。
        // 整跑 40+ 分钟后机器变慢时，这里曾出现过 DOM 值已到、draft 还空的一拍。
        await expect(win.locator("[data-testid=composer]")).toHaveValue(text);
        await expect(win.locator("[data-testid=send]")).toBeEnabled({ timeout: 20_000 });
        await win.locator("[data-testid=composer]").press("Enter");
        /*
         * 先确认这番话**真的发出去了**（用户气泡），再等回声。
         *
         * 只等回声的话，两种完全不同的失败会写成同一句话：
         * ① 回车没生效（这一句压根没发）② 发了但助手没回。整跑里 ① 更常见，
         * 而它的失败信息看起来像 ② —— 排查方向从一开始就错了。
         */
        await expect(win.locator("[data-testid=user-text]").last()).toHaveText(text, {
          timeout: 20_000,
        });
        // 用 last() 而不是 first()：这条用例要发三句，first() 永远是第一句的回声
        await expect(win.locator("[data-testid=bot-text]").last()).toContainText(text, {
          timeout: 20_000,
        });
      },
      async openSessions(): Promise<void> {
        await win.locator("[data-testid=open-sessions]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      },
      async search(query: string): Promise<void> {
        await win.locator("[data-testid=session-search]").fill(query);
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

test("搜「汉堡」命中说过「牛肉汉堡」的那条，命中词带高亮标记", async () => {
  // 整跑 40+ 分钟后机器变慢，这三条要走多次启动与 20 秒级等待：给足时间（断言不变）
  test.slow();
  const session = await openApp();
  try {
    const { win } = session;
    await session.say("今天中午吃的是牛肉汉堡");
    await session.say("下午三点开评审会");
    await session.say("晚上去跑步");

    await session.openSessions();
    await session.search("汉堡");

    const hit = win.locator("[data-testid=search-hit]").first();
    await expect(hit).toBeVisible({ timeout: 10_000 });
    // 子串命中的就是这条：中文按字切，"汉堡"能命中"牛肉汉堡"
    await expect(hit).toContainText("牛肉汉堡");

    // 高亮必须是结构化的 <mark data-hl>，不是把标签拼进文本
    const mark = hit.locator("mark[data-hl]").first();
    await expect(mark).toBeVisible({ timeout: 10_000 });
    await expect(mark).toHaveText("汉堡");

    // 断言真的画出来了：字体默认底色是透明，透明就等于没高亮
    const background = await mark.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(background).not.toBe("rgba(0, 0, 0, 0)");
    expect(background).not.toBe("transparent");
  } finally {
    await session.close();
  }
});

test("搜带引号的整句：不出现语法错误，有命中就显示、没命中就说人话", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.say('它说"你好"然后挂了电话');

    await session.openSessions();

    // ① 带引号的整句：引号是分隔符，剩下的字照常搜
    await session.search('它说"你好"');
    const hit = win.locator("[data-testid=search-hit]").first();
    await expect(hit).toBeVisible({ timeout: 10_000 });
    await expect(hit).toContainText("你好");
    // 语法错误会走红色的搜索错误条；这里必须一条都没有
    await expect(win.locator("[data-testid=search-error]")).toHaveCount(0);

    // ② 搜一个肯定搜不到的词：给的是人话，同样不许冒出 SQL/FTS 报错
    await session.search('zzz"没这个"((词))*');
    await expect(win.locator("[data-testid=search-empty]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=search-empty]")).toContainText("没找到");
    const panelText = (await win.locator("[data-testid=sessions-panel]").innerText()).toLowerCase();
    for (const jargon of ["fts5", "syntax error", "sqlite", "no such column", "malformed match"]) {
      expect(panelText).not.toContain(jargon);
    }
  } finally {
    await session.close();
  }
});
