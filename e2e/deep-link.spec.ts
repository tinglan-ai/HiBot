import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 深链的两条落点：hibot://open/tasks 与 hibot://open/session/<id>（HIB-148 收尾）。
 *
 * 上一轮只验了"不认识的路径不误开"（e2e/notify.spec.ts，走的是真·第二实例 + argv），
 * 这两条落点从来没有 E2E——解析与 IPC 都通了，但"渲染器收到之后真的把界面切过去"没人守。
 *
 * 这里刻意**不走第二实例**，而是直接在主进程里 `webContents.send` 同一条通道：
 * - 已经验过的部分不再重复花 15 秒起一个 Electron：argv → findDeepLink → 发送 那段
 *   由 main/deep-link.spec.ts（解析）与 notify.spec.ts（argv → 窗口）覆盖；
 * - 这条用例要盯的是**渲染器的反应**（lib/ui-events.ts 的广播 + App 的 onOpen），
 *   而它在真机上唯一的入口就是这个通道名。通道名与 main/deep-link.ts 的
 *   DEEP_LINK_CHANNEL 钉在一起（e2e 不 import 主进程源码：那是另一套 tsconfig）。
 */
const DEEP_LINK_CHANNEL = "hibot:deep-link";

/** 截图放 .tmp/（已 gitignore），文件名带支线前缀，别和别的 spec 撞 */
const SHOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../.tmp");

interface Launched {
  app: ElectronApplication;
  win: Page;
  say(text: string): Promise<void>;
  close(): Promise<void>;
}

async function openApp(): Promise<Launched> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-deeplink-"));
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
      app,
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close().catch(() => undefined);
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
    throw error;
  }
}

/**
 * 派发一次深链。
 *
 * 走的是 preload 真正监听的那条通道，所以 preload 的攒消息/转发、渲染器的
 * normalizeOpenTarget、ui-events 广播、App 的 onOpen 全在链路上——被跳过的只有
 * "从 argv/URL 解析出这个对象"那一步，而它已经有单测。
 */
async function dispatchDeepLink(app: ElectronApplication, target: unknown): Promise<void> {
  // 通道名走参数传进去：evaluate 的函数体是序列化后在主进程里求值的，闭包里的常量看不到
  await app.evaluate(
    ({ BrowserWindow }, input) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win === undefined) throw new Error("没有可派发的窗口");
      win.webContents.send(input.channel, input.target);
    },
    { channel: DEEP_LINK_CHANNEL, target },
  );
}

/** 宿主地址与令牌都在 preload 暴露的桥里（渲染器自己就是这么拿的） */
async function bridge(win: Page): Promise<{ origin: string; token: string }> {
  return win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
}

/**
 * 用宿主接口建一个带标题的会话，返回它的 id。
 *
 * 为什么不点界面：界面一次只显示一个会话，切来切去只能造出"当前那一个"，
 * 而这条用例要的是"界面现在在 A，深链指向 B"。标题就是辨认 B 的唯一凭据。
 */
async function createTitledSession(win: Page, title: string): Promise<string> {
  const base = await bridge(win);
  const headers = { authorization: `Bearer ${base.token}`, "content-type": "application/json" };
  const agentsRes = await fetch(`${base.origin}/v1/agents`, { headers });
  const agents = (await agentsRes.json()) as { agents: Array<{ id: string }> };
  const agentId = agents.agents[0]?.id;
  if (agentId === undefined) throw new Error("宿主里没有默认 Bot");
  const created = await fetch(`${base.origin}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ agentId, title }),
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { session: { id: string } };
  return body.session.id;
}

test("hibot://open/tasks 真的打开任务中心", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=jobs-panel]")).toHaveCount(0);

    await dispatchDeepLink(session.app, { kind: "tasks" });

    // 任务中心是懒加载面板：先出「打开中…」占位再出真内容，所以给足超时别卡在 chunk 上
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 20_000 });
    // 打开的是任务中心，不是"碰巧别的面板也弹了"
    await expect(win.locator("[data-testid=approvals-panel]")).toHaveCount(0);

    // 截图前关掉动画：headless 里 CSS 动画停在第一帧，截出来是半透明的
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await win.screenshot({ path: join(SHOT_DIR, "deeplink-tasks.png") });
  } finally {
    await session.close();
  }
});

test("hibot://open/session/<id> 把顶栏切到那一条对话", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 先在这个会话里说一句话，让"当前对话"有内容可认；随后才建目标会话
    await session.say("这一句留在原来的对话里");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("这一句留在原来的对话里", {
      timeout: 20_000,
    });
    // 旧会话里确实有一条用户消息：下面"切过去之后是 0 条"才有意义
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
    const title = "深链目标对话";
    const targetId = await createTitledSession(win, title);
    // 目标会话不是当前会话：顶栏此刻不该已经显示它
    await expect(win.locator("[data-testid=open-sessions]")).not.toContainText(title);

    await dispatchDeepLink(session.app, { kind: "session", sessionId: targetId });

    // 顶栏的按钮文字就是当前会话标题：换了标题 = 真的切过去了（不只是"没报错"）
    await expect(win.locator("[data-testid=open-sessions]")).toContainText(title, { timeout: 20_000 });
    // 切过去之后正文是目标会话的（空会话），旧会话那句不能跟过来
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(0);
    // 同一个 Bot 自己名下的两个会话，Bot 不该被换掉
    await expect(win.locator("[data-testid=current-bot]")).toContainText("HiBot");
    await expect(win.locator(".pill")).toHaveText(/已连接/);

    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await win.screenshot({ path: join(SHOT_DIR, "deeplink-session.png") });
  } finally {
    await session.close();
  }
});
