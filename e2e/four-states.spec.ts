import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 四态抽查（HIB-153）：空 / 加载 / 错误 / 离线。
 *
 * 这些用例针对的不是"分支存不存在"，而是**假态**——失败被画成"这里什么都没有"。
 * 造失败的办法是 Playwright 的 route：让某一条接口按宿主的样子回 500。
 * 这是渲染器真的会收到的一种响应（不是把界面骗过去），也不需要给宿主加测试开关：
 * 宿主只留了 HIBOT_FAIL_AGENTS 这一个口子，而它管不到任务列表、归档列表与审批待办。
 *
 * 每条用例都在验同一件事的两面：
 * 1. 失败时**不能**出现空态文案（那是骗人）；
 * 2. 错误态上的「重试」真的会重新拉一次——撤掉失败之后，界面回到真实的空态/内容。
 */

/** 删临时数据目录：Windows 上退出后文件可能还被占着，收尾失败不该把已通过的用例判红 */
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

interface Session {
  win: Page;
  close(): Promise<void>;
}

async function openApp(): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-four-states-"));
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
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    cleanup(home);
    throw error;
  }
}

/**
 * 让某个接口（按 pathname 认，不认查询串）回 500。
 *
 * 用 pathname 而不是 glob：带查询串的 glob 匹配要靠猜，而"哪一条接口"这件事
 * 本来就该按路径说清楚。/v1/approvals 与 /v1/approvals/history 是两条不同的接口，
 * 前者用 pathname 相等正好把它们分开。
 */
async function failEndpoint(win: Page, pathname: string): Promise<(url: URL) => boolean> {
  return failMatching(win, (url) => url.pathname === pathname);
}

/** 按谓词失败（路径里带 id 的那几条接口用得上）。返回值就是 unroute 时要传的同一个匹配器 */
async function failMatching(
  win: Page,
  match: (url: URL) => boolean,
): Promise<(url: URL) => boolean> {
  await win.route(match, (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ code: "INTERNAL", detail: "四态抽查：这条接口被故意打回 500。" }),
    }),
  );
  return match;
}

/** 读历史：/v1/sessions/<id>/messages（id 是随机的，只能按后缀认） */
function isMessagesUrl(url: URL): boolean {
  return url.pathname.endsWith("/messages");
}

test("对话区历史拉取失败：说「没读到」并能重试，而不是「跟小周说点什么」", async () => {
  // 整跑 40+ 分钟后机器变慢，这三条要走多次启动与 20 秒级等待：给足时间（断言不变）
  test.slow();
  const session = await openApp();
  try {
    const { win } = session;
    // 只打"读历史"这一条：POST /v1/sessions、列表接口都照常，所以失败点只有一个
    const match = await failMatching(win, isMessagesUrl);

    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new]").click();

    // 老代码这时画的是一个空态（「跟「HiBot」说点什么」之类）——记录其实在库里，只是这次没读到。
    // 三种空态的标题都带 .empty__title，所以这条断言与"这台机器上模型配没配"无关
    const error = win.locator("[data-testid=chat-load-error]");
    await expect(error).toBeVisible({ timeout: 10_000 });
    await expect(error).toContainText("没能读到这段对话");
    await expect(win.locator(".empty__title")).toHaveCount(0);

    // 正文里那颗「重试」真的重读：读到了，正文就回到某个真实的空态（不再是错误态）
    await win.unroute(match);
    await win.locator("[data-testid=chat-load-retry]").click();
    await expect(win.locator("[data-testid=chat-load-error]")).toHaveCount(0);
    await expect(win.locator(".empty__title")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.close();
  }
});

test("任务列表拉取失败：说「没读到」，不能画成「还没有任务」；重试后回到真实空态", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const match = await failEndpoint(win, "/v1/tasks");

    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 10_000 });

    // 假态的反面：错误态 + 原因，且空态文案一个字都不许出现
    const error = win.locator("[data-testid=task-load-error]");
    await expect(error).toBeVisible({ timeout: 10_000 });
    await expect(error).toContainText("没能读到任务列表");
    await expect(error).toContainText("500");
    await expect(win.locator("[data-testid=task-empty]")).toHaveCount(0);

    /*
     * 失败消失之后要回到"确实没有任务"，而不是永远停在错误态。
     *
     * 这里不点「重试」而是等面板自己好：任务列表每 2 秒轮询一次，点了反而有竞态——
     * 轮询可能刚好先恢复，错误态连同那颗按钮一起消失，点击就落空了。
     * 重试按钮本身在「已归档」和「需要你」两条用例里点（同一颗组件、同一种接法）。
     */
    await win.unroute(match);
    await expect(win.locator("[data-testid=task-empty]")).toBeVisible({ timeout: 15_000 });
    await expect(win.locator("[data-testid=task-load-error]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test("已归档拉取失败：不能画成「还没有归档的 Bot」；重试后回到真实空态", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const match = await failEndpoint(win, "/v1/agents/archived");

    await win.locator("[data-testid=open-archived]").click();
    const panel = win.locator("[data-testid=archived-panel]");
    await expect(panel).toBeVisible({ timeout: 10_000 });

    await expect(win.locator("[data-testid=archived-load-error]")).toBeVisible({ timeout: 10_000 });
    // "还没有归档的 Bot" 与失败必须分开：Bot 可能真的归档着，只是这次没读到
    await expect(panel).not.toContainText("还没有归档的 Bot");

    // 左栏的「已归档（0）」也是同一句假话：读失败时括号与数字都不许出现
    const archivedEntry = win.locator("[data-testid=open-archived]");
    await expect(archivedEntry).toHaveText("已归档");
    await expect(win.locator("body")).not.toContainText("已归档（0）");

    await win.unroute(match);
    await win.locator("[data-testid=archived-load-retry]").click();
    await expect(panel).toContainText("还没有归档的 Bot", { timeout: 10_000 });
    await expect(win.locator("[data-testid=archived-load-error]")).toHaveCount(0);
    // 读成功且真的是 0：必须写回 0，不能把 0 一律藏掉（"一个都没有"是有效信息）
    await expect(archivedEntry).toHaveText("已归档（0）");
  } finally {
    await session.close();
  }
});

test("待审批拉取失败：不能画成「暂无待办」；重试后回到真实空态", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 只打待办这一条：/v1/approvals/history 落在别的 pathname 上，历史页签照常能读
    const match = await failEndpoint(win, "/v1/approvals");

    await win.locator("[data-testid=open-approvals]").click();
    await expect(win.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 10_000 });

    await expect(win.locator("[data-testid=approvals-pending-error]")).toBeVisible({ timeout: 10_000 });
    // 说「暂无待办」等于告诉用户没人等他——而其实只是没读到
    await expect(win.locator("[data-testid=approvals-pending]")).not.toContainText("暂无待办");

    // 页签上的「待处理 0」也是假话：读失败时整块计数都不画，页面上一个数字都不留
    const pendingTab = win.locator("[data-testid=approvals-tab-pending]");
    await expect(pendingTab).toHaveText("待处理");
    await expect(pendingTab.locator(".approvals-tab__count")).toHaveCount(0);
    await expect(win.locator("body")).not.toContainText(/待处理\s*0/);

    await win.unroute(match);
    await win.locator("[data-testid=approvals-pending-retry]").click();
    await expect(win.locator("[data-testid=approvals-empty]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=approvals-pending-error]")).toHaveCount(0);
    // 读成功且真的是 0：0 是有效信息，必须显示（不许把 0 改成"—"了事）
    await expect(pendingTab).toHaveText(/待处理\s*0/);
  } finally {
    await session.close();
  }
});

test("已记住的授权拉取失败：标题不给数字，也不说「还没有记住任何授权」；恢复后 0 照常显示", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 启动时那次 /v1/grants 已经成功（确实是 0 条）；从这里开始让它失败，
    // 钉的是"先成功后失败"——旧值（0）也不能替这次失败背书
    const match = await failEndpoint(win, "/v1/grants");

    await win.locator("[data-testid=open-approvals]").click();
    const panel = win.locator("[data-testid=approvals-panel]");
    await expect(panel).toBeVisible({ timeout: 10_000 });

    const grants = win.locator("[data-testid=approvals-grants]");
    await expect(grants.locator("[data-testid=approvals-grants-error]")).toBeVisible({ timeout: 10_000 });
    await expect(grants).toContainText("没读到");
    // 失败时括号与数字都不出现；「还没有记住任何授权」是断言，也不许出现
    await expect(grants).not.toContainText("已记住的授权（0）");
    await expect(grants).not.toContainText("还没有记住任何授权");

    // 恢复后重新拉一次：0 是有效信息，必须写回（0），不能把 0 一律藏掉
    await win.unroute(match);
    await panel.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(panel).toHaveCount(0);
    await win.locator("[data-testid=open-approvals]").click();
    await expect(win.locator("[data-testid=approvals-grants]")).toContainText("已记住的授权（0）", {
      timeout: 10_000,
    });
  } finally {
    await session.close();
  }
});

test("对话面板加载中：慢响应先给骨架，不先画「还没有对话」", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 故意慢 600ms：只有真的等久了才该出现骨架，而"还没读到"这段时间不能画空态
    await win.route(
      (url) => url.pathname === "/v1/sessions",
      async (route) => {
        await new Promise((done) => setTimeout(done, 600));
        await route.continue();
      },
    );
    await win.locator("[data-testid=open-sessions]").click();
    const panel = win.locator("[data-testid=sessions-panel]");
    await expect(panel).toBeVisible({ timeout: 10_000 });

    // 打开的这一刻：老代码会立刻画「还没有对话」（其实是没读到）
    await expect(win.locator("[data-testid=sessions-empty]")).toHaveCount(0);
    // 过了 120ms 的阈值才出现骨架（快速响应时不闪，所以它不该在第一帧就在）
    await expect(win.locator("[data-testid=sessions-skeleton]")).toBeVisible({ timeout: 5_000 });
    await expect(win.locator("[data-testid=sessions-empty]")).toHaveCount(0);

    // 响应到货：骨架退场，真实的那一个对话出来
    await expect(win.locator("[data-testid=session-item]")).toHaveCount(1, { timeout: 10_000 });
    await expect(win.locator("[data-testid=sessions-skeleton]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test("离线时点「新建对话」：给一句人话，按钮仍可按（禁用等于不说原因）", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 只拨"界面认为断线"这一层：宿主仍在，面板能读到列表，所以失败的只可能是这次写操作
    await win.evaluate(() => {
      (window as unknown as { __hibotForceOffline?: boolean }).__hibotForceOffline = true;
    });
    await expect(win.locator("[data-testid=offline-banner]")).toBeVisible({ timeout: 10_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await expect(win.locator("[data-testid=session-item]")).toHaveCount(1, { timeout: 10_000 });

    const create = win.locator("[data-testid=session-new]");
    await expect(create).toBeEnabled();
    await create.click();

    const notice = win.locator("[data-testid=sessions-notice]");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("没连上宿主");
    // 失败就是失败：面板不许自己收起来，列表也不许多出一条
    await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
    await expect(win.locator("[data-testid=session-item]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});
