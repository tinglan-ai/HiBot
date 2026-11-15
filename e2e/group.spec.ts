import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/** Windows 上 Electron 刚退出时文件可能还被占着；收尾失败不该把一条已通过的用例判红 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 交给系统清理 */
  }
}

/**
 * 群聊的真机验收。
 *
 * 要证明的不是"表单能提交"，而是：一句话发出去，两个同事**各自**回，
 * 界面上分得清谁是谁；重启后这个群还在，而且每个参与者都能找到它。
 */
async function openApp(
  home = mkdtempSync(join(tmpdir(), "hibot-e2e-group-")),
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
      async closeKeepHome(): Promise<void> {
        await app.close();
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    cleanup(home);
    throw error;
  }
}

test("群聊：两个同事在同一个对话里各自回复，署名分得清", async () => {
  const session = await openApp();
  try {
    const { win } = session;

    // 当前是 HiBot，先建一个同事
    await session.newBot("小周");

    // 从「对话」面板建群：当前 Bot（小周）是主 Bot，勾上 HiBot
    await session.openSessions();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 顶栏亮出群聊人数：单聊和群聊不能长得一样
    await expect(win.locator("[data-testid=group-badge]")).toContainText("2");

    await session.say("周会开始");
    // 两条回复：两个 Bot 各一条
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });

    // 署名分别写着两个名字。这是"不是同一个人在自问自答"的唯一证据
    const roles = await win.locator(".msg__role").allTextContents();
    expect(roles.some((text) => text.includes("HiBot"))).toBe(true);
    expect(roles.some((text) => text.includes("小周"))).toBe(true);

    // 用户那句话只有一条，不是每个 Bot 各存一份
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});

test("群里发送后能看到正在输入，回复完自动消失", async () => {
  // mock 默认瞬间回完，指示器活不过一帧；放慢模型才能稳定观察到这段状态
  const session = await openApp(undefined, { HIBOT_MOCK_DELAY_MS: "500" });
  try {
    const { win } = session;

    await session.newBot("小周");
    await session.openSessions();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await session.say("在吗");

    const typing = win.locator("[data-testid=typing]");
    await expect(typing).toBeVisible({ timeout: 15_000 });
    await expect(typing).toContainText("正在输入");

    // 两只 Bot 都回完后必须灭灯：false 帧丢了的话这里会一直挂着
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
    await expect(typing).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await session.close();
  }
});

test("群里能加人、能请人退群；@ 谁只有谁回", async () => {
  const session = await openApp();
  try {
    const { win } = session;

    // 先建两个同事，再回到小周：群从小周的对话列表里建
    await session.newBot("小周");
    await session.newBot("老李");
    await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();

    await session.openSessions();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    // 第一个成员是 HiBot（列表里它排第一）
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });
    await expect(win.locator("[data-testid=group-badge]")).toContainText("2");

    // @ 谁只有谁回：一句 @HiBot 出去，只该有一条回复，署名 HiBot
    await session.say("@HiBot 你看下这个方案");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(1, { timeout: 30_000 });
    // 只有 HiBot 回：署名里有 HiBot、没有小周（群主小周一个字都没说）
    const roles = await win.locator(".msg__role").allTextContents();
    expect(roles.some((text) => text.includes("HiBot"))).toBe(true);
    expect(roles.some((text) => text.includes("小周"))).toBe(false);

    // 打开「对话」就能看到群成员并加人
    await session.openSessions();
    await expect(win.locator("[data-testid=group-members]")).toBeVisible();
    await expect(win.locator("[data-testid=group-member-chip]")).toHaveCount(2);
    // 只有一个可以加的人（老李），所以下标 1 就是它；0 是「+ 加人」
    await win.locator("[data-testid=group-member-add]").selectOption({ index: 1 });
    await expect(win.locator("[data-testid=group-member-chip]")).toHaveCount(3, { timeout: 10_000 });
    await expect(win.locator("[data-testid=group-badge]")).toContainText("3");

    // 请老李退群：只剩两个，顶栏徽标跟着降
    await win
      .locator("[data-testid=group-member-chip]", { hasText: "老李" })
      .locator("[data-testid=group-member-remove]")
      .click();
    await expect(win.locator("[data-testid=group-member-chip]")).toHaveCount(2, { timeout: 10_000 });
    await expect(win.locator("[data-testid=group-badge]")).toContainText("2");
  } finally {
    await session.close();
  }
});

test("群聊重启后还在，另一个参与者也能找到它", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-group-restart-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await session.newBot("小周");
      await session.openSessions();
      await win.locator("[data-testid=session-new-group]").click();
      await win.locator("[data-testid=group-member]").first().check();
      await win.locator("[data-testid=group-create]").click();
      await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

      await session.say("记一下：周五交周报");
      await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
      await session.closeKeepHome();
    }

    {
      const session = await openApp(home);
      const { win } = session;

      // 重启后默认 Bot 是 HiBot；它是群的参与者，最近会话就是这个群
      await expect(win.locator("[data-testid=group-badge]")).toBeVisible({ timeout: 20_000 });
      await expect(win.locator("[data-testid=user-text]").first()).toHaveText("记一下：周五交周报");

      // 切到小周，打开对话面板：同一个群也在它自己的列表里
      await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();
      await session.openSessions();
      await expect(win.locator("[data-testid=session-group]").first()).toBeVisible({ timeout: 10_000 });
      await session.closeKeepHome();
    }
  } finally {
    cleanup(home);
  }
});
test("群聊里打 @ 就有名字可选，选完发出去只有那个人回", async () => {
  const session = await openApp();
  try {
    const { win } = session;

    await session.newBot("小周");
    await session.openSessions();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    const composer = win.locator("[data-testid=composer]");
    // 刚打出 @：群里两个人都在列表里，用户不用背名字
    await composer.fill("@");
    await expect(win.locator("[data-testid=mention-list]")).toBeVisible();
    await expect(win.locator("[data-testid=mention-option]")).toHaveCount(2);

    // 继续打字按前缀收窄
    await composer.fill("@小");
    await expect(win.locator("[data-testid=mention-option]")).toHaveCount(1);
    await expect(win.locator("[data-testid=mention-option]").first()).toContainText("小周");

    // 回车是"就他"，不是"把这个字发出去"
    await composer.press("Enter");
    await expect(composer).toHaveValue("@小周 ");
    await expect(win.locator("[data-testid=mention-list]")).toHaveCount(0);

    // 再回车才是真的发送
    await composer.press("Enter");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(1, { timeout: 30_000 });
    const roles = await win.locator(".msg__role").allTextContents();
    expect(roles.some((text) => text.includes("小周"))).toBe(true);
    expect(roles.some((text) => text.includes("HiBot"))).toBe(false);
  } finally {
    await session.close();
  }
});
test("群里加人之后，会话历史里留下系统提示", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.newBot("小周");
    await session.newBot("老李");
    // 回到小周，从小周的对话面板建群
    await win.locator("[data-testid=bot-item]").filter({ hasText: "小周" }).click();
    await session.openSessions();
    await win.locator("[data-testid=session-new-group]").click();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await session.openSessions();
    await expect(win.locator("[data-testid=group-members]")).toBeVisible();
    // 下拉里第一个候选是 HiBot（已在群里，不会出现在下拉里），这里选老李
    const options = await win.locator("[data-testid=group-member-add] option").allTextContents();
    const target = options.findIndex((text) => text.includes("老李"));
    expect(target).toBeGreaterThan(0);
    await win.locator("[data-testid=group-member-add]").selectOption({ index: target });
    await expect(win.locator("[data-testid=group-member-chip]")).toHaveCount(3, { timeout: 10_000 });
    await win.locator("[data-testid=sessions-panel]").getByRole("button", { name: "关闭" }).click();

    await expect(win.locator("[data-testid=system-notice]")).toContainText("老李 加入了群聊", {
      timeout: 10_000,
    });
  } finally {
    await session.close();
  }
});
