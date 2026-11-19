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
 */

/** 与 packages/host/src/group-summary.ts 的 SUMMARY_MOCK_REPLY 保持一致 */
const MOCK_TEXT = "这个群在定周五的周报，顺带提醒补测试。";
const MOCK_POINTS = ["周五交周报", "回复要顺手补上测试"];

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

async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-summary-"))) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "summary" },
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
        await win.locator("[data-testid=sessions-panel] .settings__actions .btn").click();
        await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
      },
      /** 建一个两人群：当前 Bot（小周）是主 Bot，勾上 HiBot */
      async makeGroup(): Promise<void> {
        await win.locator("[data-testid=session-new-group]").click();
        await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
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
      // 花钱的事写在按钮旁边
      await expect(block).toContainText("会调用一次模型");

      // 位置：在会话列表上面（摘要属于"这个群是什么"的元信息，不是列表里的一条）
      const blockBox = await block.boundingBox();
      const firstRowBox = await win.locator("[data-testid=session-item]").first().boundingBox();
      expect(blockBox).not.toBeNull();
      expect(firstRowBox).not.toBeNull();
      expect(blockBox!.y).toBeLessThan(firstRowBox!.y);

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
