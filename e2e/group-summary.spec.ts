import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 群聊摘要的真机验收。
 *
 * 要证明的不是"点了按钮有个请求"，而是：
 * ① 模型给的一句话与要点真的画在「对话」面板上，而且重启之后还在（落库可复用）；
 * ② 聊了新内容再打开面板，它说得出"之后还有几条"，点更新之后那句提示消失。
 *
 * 模型走 HIBOT_MOCK_SCRIPT=summary：摘要请求回固定 JSON，其余请求照旧回显。
 * 纯回显只能走到降级路径（整段回显当总述），那样就证明不了要点真的渲染出来了。
 *
 * 后两条用例换成 HIBOT_MOCK_SUMMARY_STYLE=messy：真网关式乱回（寒暄 + 代码块 +
 * 字段名抄错 + 要点写成字符串），要证明的是归一化在真进程里真的收敛成"一句话 + 要点"。
 */

/** 与 packages/host/src/group-summary.ts 的 SUMMARY_MOCK_REPLY 保持一致 */
const MOCK_TEXT = "这个群在定周五的周报，顺带提醒补测试。";
const MOCK_POINTS = ["周五交周报", "回复要顺手补上测试"];

/** 与 packages/host/src/group-summary.ts 的 messySummaryReply 保持一致（序号 = 第几次调用） */
const MESSY_TEXT = "第 1 次：这个群在定周五的周报，顺带提醒补测试。";
const MESSY_POINTS = ["周五交周报", "回复要顺手补上测试"];

/** 与 packages/host/src/group-summary.ts 的 prose 形态保持一致 */
const PROSE_TEXT = "第 1 次：这个群主要在定周五的周报，顺带提醒大家把测试补上。";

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

async function openApp(
  home = mkdtempSync(join(tmpdir(), "hibot-e2e-summary-")),
  extraEnv: Record<string, string> = {},
) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: {
      ...env,
      HIBOT_HEADLESS: "1",
      HIBOT_HOME: home,
      HIBOT_MOCK_SCRIPT: "summary",
      ...extraEnv,
    },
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
        await expect(win.locator("[data-testid=current-bot]")).toContainText(name, { timeout: 10_000 });
      },
      async openSessions(): Promise<void> {
        await win.locator("[data-testid=open-sessions]").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      },
      async closeSessions(): Promise<void> {
        await win.getByTestId("sessions-panel").getByRole("button", { name: "关闭", exact: true }).click();
        await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
      },
      /** 在面板里点一行的主按钮切过去（面板会随之收起，和真人操作一致） */
      async selectSession(title: string): Promise<void> {
        await win
          .locator("[data-testid=session-item]")
          .filter({ hasText: title })
          .locator(".session-row__main")
          .click();
      },
      /** 建一个两人群：当前 Bot（小周）是主 Bot，勾上 HiBot。给了标题就写死，方便认行 */
      async makeGroup(title?: string): Promise<void> {
        await win.locator("[data-testid=session-new-group]").click();
        await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
        if (title !== undefined) await win.locator("[data-testid=group-title-input]").fill(title);
        await win.locator("[data-testid=group-member]").first().check();
        await win.locator("[data-testid=group-create]").click();
        await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });
        await expect(win.locator("[data-testid=group-badge]")).toContainText("2");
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

test("群聊摘要：生成后出现一句话与要点，重启还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-summary-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await session.newBot("小周");
      await session.openSessions();
      await session.makeGroup();

      // 说两句话：每句两个 Bot 各回一条
      await session.say("周五交周报。");
      await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
      await session.say("记得补测试。");
      await expect(win.locator("[data-testid=bot-text]")).toHaveCount(4, { timeout: 30_000 });

      // 还没总结过：给的是引导 + 生成按钮，不是一片空白
      await session.openSessions();
      const block = win.locator("[data-testid=group-summary]");
      await expect(block).toBeVisible();
      await expect(block).toContainText("一句话了解这个群聊了什么");
      // 块上有可见标题，而且是真的 h3：读屏能按标题列表跳进来，不是一坨大字 div
      const heading = win.getByRole("heading", { name: "群聊摘要", level: 3 });
      await expect(heading).toBeVisible();
      await expect(heading).toHaveText("群聊摘要");
      // 花钱的事写在按钮旁边
      await expect(block).toContainText("会调用一次模型");

      // 位置：在会话列表上面（摘要属于"这个群是什么"的元信息，不是列表里的一条）
      const blockBox = await block.boundingBox();
      const firstRowBox = await win.locator("[data-testid=session-item]").first().boundingBox();
      expect(blockBox).not.toBeNull();
      expect(firstRowBox).not.toBeNull();
      expect(blockBox!.y).toBeLessThan(firstRowBox!.y);

      // 摘要块与会话行的"脸"必须不一样：至少底色或圆角有一项不同，
      // 否则扫一眼会把它当成列表里的又一条会话（第 3 条视觉问题）。
      const skins = await win.evaluate(() => {
        const summary = document.querySelector("[data-testid=group-summary]") as HTMLElement;
        const row = document.querySelector("[data-testid=session-item]") as HTMLElement;
        const a = getComputedStyle(summary);
        const b = getComputedStyle(row);
        return {
          summaryBackground: a.backgroundColor,
          summaryRadius: a.borderRadius,
          rowBackground: b.backgroundColor,
          rowRadius: b.borderRadius,
        };
      });
      expect(
        skins.summaryBackground !== skins.rowBackground ||
          skins.summaryRadius !== skins.rowRadius,
      ).toBe(true);

      await win.locator("[data-testid=group-summary-generate]").click();

      // 一句话 + 要点真的画出来了（模型的固定 JSON 被解析成结构，不是一坨 JSON 文字）
      await expect(win.locator("[data-testid=group-summary-text]")).toHaveText(MOCK_TEXT, { timeout: 20_000 });
      await expect(win.locator("[data-testid=group-summary-point]")).toHaveCount(MOCK_POINTS.length);
      const points = await win.locator("[data-testid=group-summary-point]").allTextContents();
      expect(points).toEqual(MOCK_POINTS);
      // 刚生成 = 已覆盖到最新，也就没有「更新摘要」那颗按钮
      await expect(win.locator("[data-testid=group-summary-meta]")).toContainText("已是最新");
      await expect(win.locator("[data-testid=group-summary-generate]")).toHaveCount(0);

      await session.closeKeepHome();
    }

    {
      const session = await openApp(home);
      const { win } = session;
      // 重启后默认 Bot 是 HiBot，它是这个群的参与者，最近会话就是这个群
      await expect(win.locator("[data-testid=group-badge]")).toBeVisible({ timeout: 20_000 });
      await session.openSessions();
      // 摘要落在库里：不是重新生成出来的，是上次那份
      await expect(win.locator("[data-testid=group-summary-text]")).toHaveText(MOCK_TEXT, { timeout: 20_000 });
      await expect(win.locator("[data-testid=group-summary-point]")).toHaveCount(MOCK_POINTS.length);
      await session.closeKeepHome();
    }
  } finally {
    cleanup(home);
  }
});

test("群聊摘要：聊了新内容会提示还有几条，更新后提示消失", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await session.newBot("小周");
    await session.openSessions();
    await session.makeGroup();

    await session.say("周五交周报。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
    await session.say("记得补测试。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(4, { timeout: 30_000 });

    await session.openSessions();
    await win.locator("[data-testid=group-summary-generate]").click();
    await expect(win.locator("[data-testid=group-summary-text]")).toHaveText(MOCK_TEXT, { timeout: 20_000 });
    await session.closeSessions();

    // 再聊一句：这一条（连同两个 Bot 的回复）都在摘要的覆盖点之后
    await session.say("再加一条：周三评审。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(6, { timeout: 30_000 });

    await session.openSessions();
    const meta = win.locator("[data-testid=group-summary-meta]");
    await expect(meta).toContainText("之后还有 3 条新的", { timeout: 20_000 });

    // 「之后还有 N 条」是行动提示，时间戳是元信息：两句必须不同色、不同字号。
    // 读计算样式而不是 class——class 名改了不影响这条断言，真画出来什么样才算数。
    const metaInk = await win.evaluate(() => {
      const stale = document.querySelector("[data-testid=group-summary-freshness]") as HTMLElement;
      const covered = document.querySelector("[data-testid=group-summary-covered]") as HTMLElement;
      const a = getComputedStyle(stale);
      const b = getComputedStyle(covered);
      return {
        staleColor: a.color,
        staleSize: a.fontSize,
        coveredColor: b.color,
        coveredSize: b.fontSize,
      };
    });
    expect(metaInk.staleColor).not.toBe(metaInk.coveredColor);
    expect(metaInk.staleSize).not.toBe(metaInk.coveredSize);

    // 有新的才给「更新摘要」；点完覆盖点前移，提示消失
    const update = win.locator("[data-testid=group-summary-generate]");
    await expect(update).toHaveText("更新摘要");
    await update.click();
    await expect(meta).toContainText("已是最新", { timeout: 20_000 });
    await expect(meta).not.toContainText("之后还有");
    await expect(win.locator("[data-testid=group-summary-text]")).toHaveText(MOCK_TEXT);
  } finally {
    await session.close();
  }
});

/**
 * 真网关式的乱回：JSON 外面裹着寒暄与代码块、字段名写成 summary、要点是一段换行文本。
 *
 * 这条证明的是归一化：面板上出现的必须是一句话 + 两条要点，而不是一坨 JSON 文字，
 * 也不该落到"模型这次没按格式回"的降级说明上。
 *
 * 顺带把"连点两次"钉住：mock 的 text 里带着这次调用是第几次，真叠出了两次模型调用，
 * 面板上写的就是"第 2 次"。
 */
test("群聊摘要：模型回寒暄包着的 JSON、要点写成字符串，界面照样是一句话与要点", async () => {
  const session = await openApp(undefined, { HIBOT_MOCK_SUMMARY_STYLE: "messy" });
  try {
    const { win } = session;
    await session.newBot("小周");
    await session.openSessions();
    await session.makeGroup();
    await session.say("周五交周报。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });

    await session.openSessions();
    const generate = win.locator("[data-testid=group-summary-generate]");
    await expect(generate).toBeEnabled();

    // 同一帧里点两下：第二次必须在逻辑层被挡掉（按钮的 disabled 要等一次渲染才生效）
    await win.evaluate(() => {
      const button = document.querySelector("[data-testid=group-summary-generate]");
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await expect(win.locator("[data-testid=group-summary-text]")).toHaveText(MESSY_TEXT, {
      timeout: 20_000,
    });
    expect(await win.locator("[data-testid=group-summary-point]").allTextContents()).toEqual(
      MESSY_POINTS,
    );
    // 归一化成功 = 没有降级说明，也没有把模型的原话（含 JSON 与代码块）画进去
    await expect(win.locator("[data-testid=group-summary-degraded]")).toHaveCount(0);
    await expect(win.locator("[data-testid=group-summary]")).not.toContainText("以下是我整理的摘要");
    await expect(win.locator("[data-testid=group-summary-meta]")).toContainText("已是最新");
  } finally {
    await session.close();
  }
});

/**
 * 降级那条路（上一轮只有单测走过）：模型回了一段普通文本。
 *
 * 面板要把这段话原样当总述、说一句"没按格式回"，并且给出"更新摘要"让用户再试一次——
 * 绝不显示"摘要失败"，那等于把本来读得到的东西也一起藏了。
 */
test("群聊摘要：模型回一段散文，界面照给原话并说明格式没对上", async () => {
  const session = await openApp(undefined, { HIBOT_MOCK_SUMMARY_STYLE: "prose" });
  try {
    const { win } = session;
    await session.newBot("小周");
    await session.openSessions();
    await session.makeGroup();
    await session.say("周五交周报。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });

    await session.openSessions();
    await win.locator("[data-testid=group-summary-generate]").click();

    const text = win.locator("[data-testid=group-summary-text]");
    await expect(text).toHaveText(PROSE_TEXT, { timeout: 20_000 });
    // 原话是整段，不是被 JSON 包着的半截
    await expect(text).not.toContainText("{");
    // 要点为空 → 降级说明；同时给出"更新摘要"，用户点一下就能再试
    await expect(win.locator("[data-testid=group-summary-point]")).toHaveCount(0);
    await expect(win.locator("[data-testid=group-summary-degraded]")).toBeVisible();
    await expect(win.locator("[data-testid=group-summary-generate]")).toHaveText("更新摘要");
  } finally {
    await session.close();
  }
});

/**
 * 生成途中切走：一次真实调用要几秒，这几秒里用户完全可能去看另一个群。
 *
 * 那条慢回应绝不能落到别人头上——乙群必须一直是"还没总结过"的引导态，
 * 等到回应该回来之后也一样。最后回到甲群还能看到摘要，证明那次调用确实发生了
 * （否则这条用例可能只是因为请求压根没发出去而"通过"）。
 */
test("群聊摘要：生成途中切到另一个群，摘要不会画到那个群上", async () => {
  const session = await openApp(undefined, {
    HIBOT_MOCK_SUMMARY_STYLE: "messy",
    // mock 每个事件延迟 400ms：摘要那次调用要一秒多，切群才有真实窗口
    HIBOT_MOCK_DELAY_MS: "400",
  });
  try {
    const { win } = session;
    await session.newBot("小周");
    await session.openSessions();
    await session.makeGroup("甲群");
    await session.say("周五交周报。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 40_000 });

    // 第二个群（建完会直接切过去）
    await session.openSessions();
    await session.makeGroup("乙群");

    // 回到甲群开始生成，然后立刻切到乙群
    await session.openSessions();
    await session.selectSession("甲群");
    await session.openSessions();
    await expect(win.locator("[data-testid=group-summary-generate]")).toBeEnabled();
    await win.locator("[data-testid=group-summary-generate]").click();

    await session.selectSession("乙群");
    await session.openSessions();
    await expect(win.locator("[data-testid=group-summary-empty]")).toBeVisible({ timeout: 20_000 });

    // 等到那次慢调用该回来之后再看：乙群不该被甲的摘要涂上
    await win.waitForTimeout(3_000);
    await expect(win.locator("[data-testid=group-summary-text]")).toHaveCount(0);
    await expect(win.locator("[data-testid=group-summary-point]")).toHaveCount(0);
    await expect(win.locator("[data-testid=group-summary-empty]")).toContainText(
      "一句话了解这个群聊了什么",
    );

    // 回到甲群：摘要确实生成了（证明上面不是"请求根本没发出去"）
    await session.selectSession("甲群");
    await session.openSessions();
    await expect(win.locator("[data-testid=group-summary-text]")).toHaveText(MESSY_TEXT, {
      timeout: 20_000,
    });
  } finally {
    await session.close();
  }
});
