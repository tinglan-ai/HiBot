import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
  type Route,
} from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 断线感知从 30 秒缩到几秒，以及"排队的话看得见"（《03-交互》§4.4）。
 *
 * 两条用例，对应这一轮的两笔老债：
 * ① 离线时发的句子以前只体现在黄条上的一个数字；现在它们在消息流末尾各是一条待发气泡，
 *    恢复后按同一顺序变成真实消息（并且只出现一次）。
 * ② 以前要等 30 秒心跳超时才发现断线；现在事件流安静 3 秒就探一次 /v1/health，
 *    探不通立刻变离线，探通了自动回到在线。
 *
 * 断网手段仍然用 window.__hibotForceOffline（第 ① 条）：CDP 的断网断不掉**已经建立**的
 * 事件流，那条路走不通，原因见 offline.spec.ts 顶部的注释。第 ② 条不用它——它测的正是
 * "真的探出来"，所以只把 /v1/health 这一条接口打回 500，事件流本身照旧。
 *
 * 后两条是补发**失败**的两条路（上一轮只留了单测）：
 * ③ 4xx 是"这条请求本身不可能成功"：它必须离开队列（否则永远挡着后面的话），
 *    但界面必须说出来并留一个「重新发送」——静默丢用户写的话是这条功能最不能有的行为；
 * ④ 5xx/断网是"现在不行"：留在队首标「发送失败」，点一下把焦点交给错误条看原因。
 */

/** 按 pathname 认接口，不用 glob：带不带查询串、前缀是什么都不该影响"打哪一条" */
function isHealthUrl(url: URL): boolean {
  return url.pathname === "/v1/health";
}

/**
 * 用户消息的落地接口 POST /v1/sessions/:id/messages。
 *
 * 同一条路径的 GET 是"读历史"：把它一起拦掉的话界面连历史都拉不到，测的就不是发送失败了。
 * 所以下面每一个 handler 都先看方法，非 POST 一律放行。
 */
function isSendMessageUrl(url: URL): boolean {
  return /^\/v1\/sessions\/[^/]+\/messages$/.test(url.pathname);
}

/**
 * 宿主回 400：参数/长度这类错误，等多久都不会变好。
 *
 * 放在模块作用域而不是用例里：route 的 handler 是一个引用，unroute 要拿同一个函数才能撤掉，
 * 顺手也满足 lint 对"每次调用都重建函数"的那条规矩。
 */
const rejectWith400 = (route: Route): Promise<void> =>
  route.request().method() === "POST"
    ? route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ detail: "消息太长：超过 4096 字" }),
      })
    : route.continue();

/** 宿主回 500："现在不行"，下一次可能就好了 —— 与 400 的处置必须相反 */
const failWith500 = (route: Route): Promise<void> =>
  route.request().method() === "POST"
    ? route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "宿主内部错误" }),
      })
    : route.continue();

/**
 * 库里到底有几条用户消息。
 *
 * 待发/重发最容易出的错是"同一条插了两遍"（幂等键没生效、或重发时换了个新 id），
 * 那只有库能证伪——界面上两条一模一样的消息也可能是另一个真问题。
 * 只读打开：宿主用 WAL，读连接不会挡住它写。
 */
function userMessageCount(home: string): number {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role = 'user'").get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

interface Session {
  app: ElectronApplication;
  win: Page;
  /** 宿主数据目录：库就在这里面，重发有没有插出第二条只能问它 */
  home: string;
  /** 界面层断网（黄条 + 离线队列） */
  setPerceivedOffline(offline: boolean): Promise<void>;
  close(): Promise<void>;
}

async function openApp(options: { showWindow?: boolean } = {}): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-offline-fast-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    if (options.showWindow === true) {
      /**
       * 把窗口真的显示出来。
       *
       * 第 ② 条测的是静默探测，而探测有一道省电闸门：页面不可见时不探。
       * headless 启动的窗口从不 show（main/index.ts 的 headless 分支），document.hidden
       * 会一直是 true——不 show 的话这条用例永远不会触发探测。所以这里显式显示；
       * 顺带证明那道闸门的方向是对的（反过来写，这条会红）。
       */
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.show();
      });
      await win.waitForFunction(() => document.visibilityState === "visible");
    }
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      app,
      win,
      home,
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

/**
 * 等顶栏那颗状态药丸出现某段字，返回等了多久（毫秒）；一直没出现返回 -1。
 *
 * 在页面里用 setTimeout 轮询，不用 Playwright 的自动重试：这里要的是"多久之后变的状态"，
 * 而不只是"最后变成了"。也不用 rAF——无头窗口的 rAF 被节流到几乎不产帧（见 main.tsx 的注释）。
 */
async function waitForPill(win: Page, contains: string, budgetMs: number): Promise<number> {
  return await win.evaluate(
    async ({ text, budget }) => {
      const started = Date.now();
      while (Date.now() - started < budget) {
        if ((document.querySelector(".pill")?.textContent ?? "").includes(text)) {
          return Date.now() - started;
        }
        await new Promise((done) => setTimeout(done, 50));
      }
      return -1;
    },
    { text: contains, budget: budgetMs },
  );
}

test("离线连发两句：消息流末尾出现两条待发气泡，恢复后按顺序变成真实消息", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const pending = win.locator("[data-testid=pending-bubble]");
    const composer = win.locator("[data-testid=composer]");

    await session.setPerceivedOffline(true);
    await expect(win.locator("[data-testid=offline-banner]")).toBeVisible({ timeout: 10_000 });

    for (const text of ["离线第一句", "离线第二句"]) {
      await composer.fill(text);
      await composer.press("Enter");
    }

    // 排队的话在消息流里看得见：两句、按说的顺序、都还是「待发送」
    await expect(pending).toHaveCount(2);
    await expect(win.locator("[data-testid=pending-text]")).toHaveText(["离线第一句", "离线第二句"]);
    await expect(win.locator("[data-testid=pending-status]")).toHaveText(["待发送", "待发送"]);
    // 状态也给机器看：断言顺序与状态不用解析中文文案
    expect(
      await pending.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-pending-status"))),
    ).toEqual(["queued", "queued"]);

    // 不在 .thread 里：那条列表的每一行都参与虚拟滚动的行高测量，待发气泡不参与
    expect(await win.locator("[data-testid=chat-scroll] [data-testid=pending-bubble]").count()).toBe(0);

    // 位置：滚动区下方、输入框上方——视觉上接在最后一条消息后面，又不跟着滚走
    const queueBox = await win.locator("[data-testid=pending-queue]").boundingBox();
    const chatBox = await win.locator("[data-testid=chat-scroll]").boundingBox();
    const composerBox = await composer.boundingBox();
    expect(queueBox).not.toBeNull();
    expect(chatBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    if (queueBox !== null && chatBox !== null && composerBox !== null) {
      expect(queueBox.y).toBeGreaterThanOrEqual(chatBox.y + chatBox.height - 1);
      expect(queueBox.y + queueBox.height).toBeLessThanOrEqual(composerBox.y + 1);
    }

    // 黄条那边一个字没动：数字还在，还说得清有几句在排队
    await expect(win.locator("[data-testid=offline-banner]")).toContainText("待发送 2 条");
    // 待发气泡压暗了一档：与真发出去的用户气泡不同色（不是错误色——徽标上写着「待发送」）
    const bubbleColor = (testId: string): Promise<string> =>
      win
        .locator(`[data-testid=${testId}]`)
        .first()
        .evaluate((el) => getComputedStyle(el).backgroundColor);
    const pendingBg = await bubbleColor("pending-text");
    // 还没进库：库里一条用户消息都没有（排队 ≠ 发出）
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(0);

    // 恢复：气泡消失、真实消息按同一顺序出现
    await session.setPerceivedOffline(false);
    await expect(win.locator("[data-testid=pending-queue]")).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=user-text]")).toHaveText(["离线第一句", "离线第二句"], {
      timeout: 20_000,
    });
    // 幂等键生效：补发没有补出第三条、第四条
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(2);

    expect(await bubbleColor("user-text")).not.toBe(pendingBg);
  } finally {
    await session.close();
  }
});

test("静默探测：/v1/health 不通就立刻变离线，通了自动回到在线", async () => {
  const session = await openApp({ showWindow: true });
  try {
    const { win } = session;
    const pill = win.locator(".pill");
    await expect(pill).toHaveText(/已连接/);

    // 只打这一条接口：事件流照旧连着，模拟"连接看着还在、宿主其实已经不干活了"
    await win.route(isHealthUrl, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: "{}" }),
    );

    const elapsed = await waitForPill(win, "未连接", 10_000);
    /*
     * 6 秒的预算：3 秒静默 + 最多 0.5 秒的看门狗粒度 + 一次探测往返，再留一点给
     * "这台机器正忙"。实测约 2.9 秒。
     *
     * 要紧的不是这个数精确到几百毫秒，而是它必须远小于 30 秒——那正是这条用例要证明的：
     * 以前只能等心跳超时（实测断网 20 秒后顶栏还写着"已连接"），现在探一下就知道。
     */
    expect(elapsed).toBeGreaterThanOrEqual(0);
    expect(elapsed).toBeLessThan(6_000);

    // 通了：自动回到在线
    await win.unroute(isHealthUrl);
    const back = await waitForPill(win, "已连接", 10_000);
    expect(back).toBeGreaterThanOrEqual(0);

    // 先等它稳住：如果探测还在失败，3.5 秒内一定会再翻一次离线；
    // 过了这 4.5 秒仍然在线，才算真的好了
    await win.waitForTimeout(4_500);

    // 而且不会再翻回离线：连续观察 5 秒（跨过至少一个静默探测窗口），一次「未连接」都不许出现
    const flickers = await win.evaluate(async () => {
      let offline = 0;
      const started = Date.now();
      while (Date.now() - started < 5_000) {
        if ((document.querySelector(".pill")?.textContent ?? "").includes("未连接")) offline += 1;
        await new Promise((done) => setTimeout(done, 100));
      }
      return offline;
    });
    expect(flickers).toBe(0);
  } finally {
    await session.close();
  }
});

/**
 * ③ 4xx 永久失败：这条请求本身不可能成功。
 *
 * 以前的重试策略不区分"网络断了会恢复"与"这条永远发不出去"：400/413 会一直卡在队首，
 * 每次重连都重试一次、永远发不出去、永远挡着后面的话——用户以为在等网络，其实在等一个死请求。
 * 这条用例盯三件事：它离开队列、界面说清为什么、以及「重新发送」是唯一补救路径且不插重。
 */
test("4xx 永久失败：离开队列并说清原因，点「重新发送」只发出这一条", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const composer = win.locator("[data-testid=composer]");

    // 先断网，让这句话走真实的待发路径进队列
    await session.setPerceivedOffline(true);
    await expect(win.locator("[data-testid=offline-banner]")).toBeVisible({ timeout: 10_000 });
    await composer.fill("这句注定被拒");
    await composer.press("Enter");
    await expect(win.locator("[data-testid=pending-bubble]")).toHaveCount(1);

    await win.route(isSendMessageUrl, rejectWith400);
    await session.setPerceivedOffline(false);

    // 队列是"待发"的意思：死请求不能留在里面挡路
    await expect(win.locator("[data-testid=pending-queue]")).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=pending-bubble]")).toHaveCount(0);

    // 但也不能静默消失：界面上必须有一条说清"丢了一条、为什么、还能怎么补救"
    const notice = win.locator("[data-testid=pending-discarded-text]");
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText("有 1 条没能发出去");
    await expect(notice).toContainText("消息太长：超过 4096 字");
    await expect(notice).toContainText("已经放弃");
    // 内容还在：那是「重新发送」唯一的来源
    await expect(win.locator("[data-testid=pending-discarded]")).toContainText("这句注定被拒");

    // 宿主确实没收到：界面一条用户消息都没有，库里也是
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(0);
    expect(userMessageCount(session.home)).toBe(0);

    // 修好（把 route 撤掉）后点「重新发送」：放回队列并立刻补发
    await win.unroute(isSendMessageUrl, rejectWith400);
    await win.locator("[data-testid=pending-discarded-retry]").click();
    await expect(win.locator("[data-testid=user-text]")).toHaveText(["这句注定被拒"], { timeout: 20_000 });
    // 这件事了了：提示块自己让开
    await expect(win.locator("[data-testid=pending-discarded]")).toHaveCount(0);
    // 复用入队时那个幂等键：界面一条、库里也只有一条
    await expect(win.locator("[data-testid=user-text]")).toHaveCount(1);
    expect(userMessageCount(session.home)).toBe(1);
  } finally {
    await session.close();
  }
});

/**
 * ④ 5xx 可重试：这条留在队首等下一次重连，标「发送失败」。
 *
 * 上一轮只有单测盯着"失败气泡是颗按钮"，没人验证过点了之后到底发生什么。
 * 这里断言焦点真的落到错误条上（:focus 的落点，不是"某处有 aria-live"）——
 * 键盘用户要靠这一步才能读到原因、接着去重试。
 */
test("5xx 可重试：气泡留在队列里标「发送失败」，点它把焦点移到错误条", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const composer = win.locator("[data-testid=composer]");

    await session.setPerceivedOffline(true);
    await expect(win.locator("[data-testid=offline-banner]")).toBeVisible({ timeout: 10_000 });
    await composer.fill("等网络好了再发");
    await composer.press("Enter");
    await expect(win.locator("[data-testid=pending-bubble]")).toHaveCount(1);

    await win.route(isSendMessageUrl, failWith500);
    await session.setPerceivedOffline(false);

    // 5xx 是"现在不行"：留在队首，徽标明确写着失败
    await expect(win.locator("[data-testid=pending-bubble]")).toHaveAttribute(
      "data-pending-status",
      "failed",
      { timeout: 20_000 },
    );
    await expect(win.locator("[data-testid=pending-status]")).toHaveText("发送失败");
    // 它还是在"待发"里，不是被放弃的那一类
    await expect(win.locator("[data-testid=pending-discarded]")).toHaveCount(0);
    // 原因在错误条上：这是这条失败唯一能说出为什么的地方
    await expect(win.locator("[data-testid=error-bar]")).toContainText("没发出去");
    await expect(win.locator("[data-testid=error-bar]")).toContainText("宿主内部错误");
    expect(userMessageCount(session.home)).toBe(0);

    // 点失败气泡：焦点交给错误条（:focus 的真落点）
    await win.locator("[data-testid=pending-text]").click();
    await expect
      .poll(() => win.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? ""), {
        timeout: 5_000,
      })
      .toBe("error-focus-target");
  } finally {
    await session.close();
  }
});

