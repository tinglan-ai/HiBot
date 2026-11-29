import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type CDPSession, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 离线态（《03-交互》§4.4）。
 *
 * 断网用两层：
 * 1. CDP 的 Network.emulateNetworkConditions offline —— **真的**把渲染器的请求断掉
 *    （实测 fetch 立刻抛 Failed to fetch），所以排队期间不可能有请求偷偷发出去；
 * 2. window.__hibotForceOffline —— 让界面"认为自己断线了"。
 *
 * 为什么需要第 2 层：CDP 断网断不掉**已经建立**的事件流。本地宿主那条 SSE 是长连接，
 * 断网后它照旧有数据进来，界面顶栏仍显示"已连接"，要等 30 秒心跳超时才翻成离线
 * （实测断网 20 秒无变化）。E2E 等不起 30 秒，也不该为了测试改 SSE 客户端的重连策略。
 * 这个全局只在测试里被赋值，产品代码读到非 boolean 一律什么都不做。
 */

interface Session {
  win: Page;
  cdp: CDPSession;
  /** CDP 层断网/恢复：决定请求能不能出去 */
  setNetwork(offline: boolean): Promise<void>;
  /** 界面层断网/恢复：决定黄条与离线队列是否工作 */
  setPerceivedOffline(offline: boolean): Promise<void>;
  close(): Promise<void>;
}

async function openApp(script = "echo"): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-offline-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.getByTestId("composer")).toBeEnabled();
    const cdp = await win.context().newCDPSession(win);
    await cdp.send("Network.enable");
    return {
      win,
      cdp,
      async setNetwork(offline: boolean): Promise<void> {
        await cdp.send("Network.emulateNetworkConditions", {
          offline,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        });
      },
      async setPerceivedOffline(offline: boolean): Promise<void> {
        await win.evaluate((flag) => {
          (window as unknown as { __hibotForceOffline?: boolean }).__hibotForceOffline = flag;
        }, offline);
      },
      async close(): Promise<void> {
        await app.close();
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

/** 真断网：两层都拨到离线 */
async function goOffline(session: Session): Promise<void> {
  await session.setNetwork(true);
  await session.setPerceivedOffline(true);
  await expect(session.win.locator("[data-testid=offline-banner]")).toBeVisible({ timeout: 10_000 });
}

/** 恢复：先让网络真的通，再让界面知道自己通了（顺序反了就等于在断网时补发） */
async function goOnline(session: Session): Promise<void> {
  await session.setNetwork(false);
  await session.setPerceivedOffline(false);
}

test("断网时压一条黄条：横在顶栏之下、不是遮罩，输入框照样能用", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await goOffline(session);

    const banner = win.locator("[data-testid=offline-banner]");
    await expect(banner).toContainText("离线");
    // 还没排队：不写"待发送 0 条"，那读起来像字没被记住
    await expect(banner).not.toContainText("待发送");

    // 28px 的带子，不是盖住内容的浮层：几何上它夹在顶栏与消息区之间，两者都不重叠
    const box = await banner.boundingBox();
    const topbar = await win.locator(".topbar").boundingBox();
    const chat = await win.locator("[data-testid=chat-scroll]").boundingBox();
    expect(box).not.toBeNull();
    expect(topbar).not.toBeNull();
    expect(chat).not.toBeNull();
    if (box === null || topbar === null || chat === null) return;
    expect(box.height).toBe(28);
    /*
     * 黄条在顶栏之下、消息区之上，且谁都不压谁。
     *
     * 不再要求"紧贴顶栏底边"：浮起式工作区（.workspace 的 10px 内边距 + 1px 边框）
     * 让主区整体内缩，黄条自然比顶栏低十几像素——这是布局，不是遮挡。
     * 所以判据是"在顶栏底边之下、且仍在上限之内"，而不是一个绝对相等的 y。
     */
    expect(box.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
    expect(box.y).toBeLessThanOrEqual(topbar.y + topbar.height + 16);
    expect(box.y + box.height).toBeLessThanOrEqual(chat.y + 1);

    // 离线仍然能打字：输入框没被禁用（设计文档明确要求"断网也能查、也能打完这句话"）
    await expect(win.locator("[data-testid=composer]")).toBeEnabled();
    // 读屏要能听到这件事
    expect(await banner.getAttribute("role")).toBe("status");
    expect(await banner.getAttribute("aria-live")).toBe("polite");
  } finally {
    await session.close();
  }
});

test("断网时发消息：不进网络，输入框清空、黄条报「待发送 1 条」", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await goOffline(session);

    const composer = win.locator("[data-testid=composer]");
    await composer.fill("断网时写的这句");
    await composer.press("Enter");

    await expect(composer).toHaveValue("");
    await expect(win.locator("[data-testid=offline-banner]")).toContainText("待发送 1 条");
    // 排队 ≠ 发出：库里还没有这条，界面不能装作已经聊上了
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test("恢复后自动补发：绿条两秒后自己消失，那句话真的到了宿主且只插一条", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const banner = win.locator("[data-testid=offline-banner]");
    await goOffline(session);

    await win.locator("[data-testid=composer]").fill("恢复后应该自动发出去");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(banner).toContainText("待发送 1 条");
    const offlineBg = await banner.evaluate((el) => getComputedStyle(el).backgroundColor);

    await goOnline(session);

    await expect(banner).toContainText("已恢复连接", { timeout: 15_000 });
    // 说出来的是"真的发了几条"：绿条不能只说一句"好了"，用户要能核对有没有漏
    await expect(banner).toContainText("已发出 1 条");
    // 变绿：与离线时的底色不同（不写死 hex，亮暗两套主题下都成立）
    const recoveredBg = await banner.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(recoveredBg).not.toBe(offlineBg);

    // 2 秒后自己让开：它是个"刚才通了"的确认，不是常驻状态条
    await expect(banner).toHaveCount(0, { timeout: 5_000 });

    // 真的到了宿主：用户消息落库一次（幂等键生效，没有补出第二条），助手也回了
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1, { timeout: 20_000 });
    await expect(win.locator("[data-testid=user-text]")).toHaveText("恢复后应该自动发出去");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("恢复后应该自动发出去", {
      timeout: 20_000,
    });
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});

test("关闭按钮能关掉黄条；恢复时不再自动弹回来，排队的话照样发出去", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const banner = win.locator("[data-testid=offline-banner]");
    await goOffline(session);

    await win.locator("[data-testid=composer]").fill("关掉提示也别把我的话弄丢");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(banner).toContainText("待发送 1 条");

    await win.locator("[data-testid=offline-close]").click();
    await expect(banner).toHaveCount(0);

    await goOnline(session);
    // 关掉之后连"恢复"的绿条也不该冒出来：他刚说了别烦我
    await win.waitForTimeout(3_500);
    await expect(banner).toHaveCount(0);

    // 但队列照常工作：提示的显隐只管显示，管不着发不发
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("关掉提示也别把我的话弄丢", {
      timeout: 20_000,
    });
  } finally {
    await session.close();
  }
});
test("排队超过 5 条：丢最老的，但必须在黄条上说清丢了几条", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const banner = win.locator("[data-testid=offline-banner]");
    const composer = win.locator("[data-testid=composer]");
    await goOffline(session);

    for (let n = 1; n <= 6; n += 1) {
      await composer.fill(`离线第 ${n} 句`);
      await composer.press("Enter");
    }

    // 上限 5：留最新 5 条，最早那条被丢——丢话必须说出来，不能静默
    await expect(banner).toContainText("待发送 5 条");
    await expect(banner).toContainText("已丢弃 1 条");
  } finally {
    await session.close();
  }
});
