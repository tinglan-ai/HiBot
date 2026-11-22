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
 * 等到"没有未完成的助手回复"。
 *
 * 这条用例要连发几句，而界面上"这一回合结束了"没有可靠的 DOM 信号——.caret
 * 会在两次增量之间闪断，可能在回合中途通过，下一句就撞上"这一轮还在跑"的 409。
 * completed_at 是宿主写下的真值：只有回合收尾才填。库是 WAL，只读打开不干扰宿主。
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

/**
 * 群聊里多智能体协作的真机验收。
 *
 * 要证明的不是"按钮能点"，而是：被 @ 的同事把活交出去后，接手的那条回复
 * 确实署名、确实标着"由谁委派"、点开能看到理由；群回复策略改动之后，
 * 下一句真的按新策略开口。
 */
async function openApp(
  home = mkdtempSync(join(tmpdir(), "hibot-e2e-collab-")),
  extraEnv: Record<string, string> = {},
) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo", ...extraEnv },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return {
      win,
      async say(text: string): Promise<void> {
        // 先等上一回合真的收尾（查库的 completed_at，见 waitTurnsDone 的注释）
        await waitTurnsDone(home);
        const composer = win.locator("[data-testid=composer]");
        await expect(composer).toBeEnabled({ timeout: 20_000 });
        await composer.fill(text);
        // fill 之后的值也要确认：只等 enabled 不够，值没落地时回车等于发了句空话
        await expect(composer).toHaveValue(text);
        await composer.press("Enter");
        // 先确认这番话真的发出去了，再等回声：两者的失败信息不能混成一句
        await expect(win.locator("[data-testid=user-text]").last()).toHaveText(text, { timeout: 20_000 });
      },
      async newBot(name: string): Promise<void> {
        await win.locator("[data-testid=bot-new]").click();
        await win.locator("[data-testid=bot-name]").fill(name);
        await win.locator("[data-testid=bot-save]").click();
        await expect(win.locator("[data-testid=current-bot]")).toContainText(name, { timeout: 10_000 });
      },
      async openSessions(): Promise<void> {
        await win.locator("[data-testid=open-sessions]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      },
      async closeSessions(): Promise<void> {
        await win.locator("[data-testid=sessions-panel]").getByRole("button", { name: "关闭" }).click();
        await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
      },
      /** 从「对话」面板建群：当前 Bot 是主 Bot，勾上列表里第一位（HiBot） */
      async newGroup(): Promise<void> {
        await win.locator("[data-testid=session-new-group]").click();
        await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
        await win.locator("[data-testid=group-member]").first().check();
        await win.locator("[data-testid=group-create]").click();
        await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });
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

test("群聊：被 @ 的同事可以把活交给另一位，消息上标出由谁委派", async () => {
  test.slow();
  const session = await openApp(undefined, { HIBOT_MOCK_SCRIPT: "delegate" });
  try {
    const { win } = session;

    // 当前是 HiBot，先建一个同事；群从小周的对话列表里建，所以小周是主 Bot
    await session.newBot("小周");
    await session.openSessions();
    await session.newGroup();
    await expect(win.locator("[data-testid=group-badge]")).toContainText("2");

    // 只点名小周：先只有它开口，它的回复里 @HiBot 把活交出去
    await session.say("@小周 委派测试");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });

    // 两段正文分别是"发起委派的人"与"接手的人"，不能是同一句回声
    const texts = await win.locator("[data-testid=bot-text]").allTextContents();
    expect(texts.some((text) => text.includes("请你接手"))).toBe(true);
    expect(texts.some((text) => text.includes("收到，我来处理"))).toBe(true);

    // 接手的那条消息上必须标出"由谁委派"，点开能看到理由
    const delegation = win.locator("[data-testid=msg-delegation]");
    await expect(delegation).toBeVisible({ timeout: 10_000 });
    await expect(delegation).toContainText("由「小周」委派");

    const reason = win.locator("[data-testid=msg-delegation-reason]");
    // 默认收起：理由不在 DOM 里，点开才渲染（不是 display:none 藏起来）
    await expect(reason).toHaveCount(0);
    await delegation.click();
    await expect(reason).toBeVisible();
    await expect(reason).toContainText("请你接手");
  } finally {
    await session.close();
  }
});

test("群聊：未点名时默认全员回；切到『只有主 Bot 回』后就只有主 Bot 回", async () => {
  test.slow();
  const session = await openApp();
  try {
    const { win } = session;

    await session.newBot("小周");
    await session.openSessions();
    await session.newGroup();
    await expect(win.locator("[data-testid=group-badge]")).toContainText("2");

    // 默认 all：一句不点名的话，两只 Bot 各回一条
    await session.say("第一句");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });

    // 切到 primary。受控 select：PATCH 成功、列表刷新后才变值；
    // 等 value 与 enabled 都到位，才算保存完成，避免下一句还按旧策略回
    await session.openSessions();
    const policy = win.locator("[data-testid=group-reply-policy]");
    await expect(policy).toBeVisible();
    await expect(policy).toBeEnabled();
    await policy.selectOption("primary");
    await expect(policy).toHaveValue("primary");
    await expect(policy).toBeEnabled();
    await session.closeSessions();

    // 第二句：只多一条，且署名是主 Bot 小周
    await session.say("第二句");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(3, { timeout: 30_000 });
    const rolesAfterSecond = await win.locator(".msg__role").allTextContents();
    expect(rolesAfterSecond.at(-1)).toContain("小周");

    // 点名 HiBot 时，策略不该压过点名：只有被点名的回
    await session.say("@HiBot 你来说");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(4, { timeout: 30_000 });
    const rolesAfterMention = await win.locator(".msg__role").allTextContents();
    expect(rolesAfterMention.at(-1)).toContain("HiBot");

    // 切回 all：不点名又恢复全员回，多两条
    await session.openSessions();
    await expect(policy).toBeVisible();
    await expect(policy).toBeEnabled();
    await policy.selectOption("all");
    await expect(policy).toHaveValue("all");
    await expect(policy).toBeEnabled();
    await session.closeSessions();

    await session.say("第三句");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(6, { timeout: 30_000 });
  } finally {
    await session.close();
  }
});
