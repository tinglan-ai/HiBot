import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 通知与深链的真机验收（HIB-146/147/148）。
 *
 * 四条用例各守一件只有真进程才说得清的事：
 * 1. 设置项真的落在渲染器的本地存储里，重启后还是用户选的那个；
 * 2. 免打扰时段里一条都不弹，关掉之后同一时刻照弹（时间用参数钉住，不靠跑测试的时刻）；
 * 3. 一分钟里 7 条待审批只出 6 条，第 7 条并成一条摘要，不再刷屏；
 * 4. hibot:// 能把**已在运行的实例**叫到「需要你」，不认识的路径什么都不做。
 *
 * 通知本身在 headless 里发不出去（没有通知服务），所以用替身 Notification 接住
 * 每一次创建调用——hook 的分支全走真代码，只有"窗口真的响不响"这一步被替换掉。
 */

const SHOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../.tmp");

/** 摘要通知的 tag 与 main 侧无关，是渲染器 lib/notify-policy.ts 里的常量，这里按协议钉住 */
const SUMMARY_TAG = "hibot-approvals-summary";

/**
 * 假网关：每次"新回合"都要求一次需要审批的命令，拿到工具结果之后收尾。
 *
 * 为什么不用内置的 HIBOT_MOCK_SCRIPT：那个脚本化 Provider 只在**第一次**请求里发起
 * 工具调用（之后一律回文本），一个进程里只造得出一条待审批。而这轮要验的恰恰是
 * "多条待审批同时挂着"时的通知上限。
 *
 * 参数里带递增编号，每条审批的目标都不同——同一条命令重复七遍虽然也能建出七条记录，
 * 但"六个通知长得一模一样"时人在图上分不出谁替换了谁。
 */
function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

async function startGateway(): Promise<{ baseURL: string; close: () => Promise<void> }> {
  let issued = 0;
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      let roles: string[] = [];
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ role?: string }> };
        roles = (parsed.messages ?? []).map((message) => message.role ?? "");
      } catch {
        // body 读不出来也当新回合：至少让这一轮拿到一次工具调用，失败才看得见
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (roles.includes("tool")) {
        res.end(frame({ content: "操作处理完成。" }, "stop"));
        return;
      }
      issued += 1;
      res.end(
        frame(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${issued}`,
                type: "function",
                function: { name: "run_command", arguments: JSON.stringify({ command: `rmdir /s /q build-${issued}` }) },
              },
            ],
          },
          "tool_calls",
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

interface Note {
  title: string;
  body: string;
  tag: string;
}

function makeHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Windows 上退出后可能还被占用，交给系统清理
  }
}

async function launch(dir: string, script: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(dir),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: dir, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/**
 * 替身 Notification + 把窗口压成"不在前台"。
 *
 * 两件都必须做：headless 里没有通知服务，而 hasFocus 在无头窗口里恒为 false 也不可靠
 * （窗口从未 show 过）。不压 hasFocus 的话，"后台才弹"这条前提随时可能不成立。
 */
async function installFakeNotifications(win: Page): Promise<void> {
  await win.evaluate(() => {
    const w = window as unknown as {
      __notes: Array<{ title: string; body: string; tag: string; click: () => void }>;
      Notification: unknown;
    };
    w.__notes = [];
    class FakeNotification {
      static permission = "granted";
      private handler: (() => void) | null = null;
      constructor(title: string, options: { body?: string; tag?: string }) {
        w.__notes.push({
          title,
          body: options.body ?? "",
          tag: options.tag ?? "",
          click: () => this.handler?.(),
        });
      }
      addEventListener(_type: string, handler: () => void): void {
        this.handler = handler;
      }
      close(): void {}
    }
    w.Notification = FakeNotification;
    Object.defineProperty(document, "hasFocus", { value: () => false, configurable: true });
  });
}

const notes = (win: Page): Promise<Note[]> =>
  win.evaluate(() => (window as unknown as { __notes?: Note[] }).__notes ?? []);

/**
 * 把渲染器的时钟钉到某个钟点。
 *
 * 免打扰是"本地的几点"，所以只改 Date.now 就够了：策略判定走 deps.now()（默认就是 Date.now）。
 * 取"下一个该钟点"而不是"今天该钟点"：已经过了 23:00 时钉到过去会让审批看起来
 * 快过期了，测出来的东西就掺进了别的因素。
 */
async function pinClock(win: Page, hour: number): Promise<void> {
  await win.evaluate((target) => {
    const at = new Date();
    at.setHours(target, 0, 0, 0);
    if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
    const fixed = at.getTime();
    Date.now = () => fixed;
  }, hour);
}

const storedNotify = (win: Page): Promise<unknown> =>
  win.evaluate(() => JSON.parse(localStorage.getItem("hibot.notify") ?? "null") as unknown);

interface Bridge {
  origin: string;
  token: string;
}

function api(base: Bridge) {
  const headers = { authorization: `Bearer ${base.token}`, "content-type": "application/json" };
  return {
    get: (path: string) => fetch(`${base.origin}${path}`, { headers }),
    post: (path: string, body: unknown) =>
      fetch(`${base.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
    put: (path: string, body: unknown) =>
      fetch(`${base.origin}${path}`, { method: "PUT", headers, body: JSON.stringify(body) }),
  };
}

async function bridge(win: Page): Promise<Bridge> {
  return win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
}

/** 让宿主改用假网关：不配的话它没有 provider，发消息只会报"没配模型" */
async function configureModel(base: Bridge, baseURL: string): Promise<void> {
  const saved = await api(base).put("/v1/settings/model", { baseURL, model: "test-model", apiKey: "sk-e2e-notify" });
  expect(saved.status).toBe(200);
}

async function defaultAgentId(base: Bridge): Promise<string> {
  const list = (await (await api(base).get("/v1/agents")).json()) as { agents: Array<{ id: string; name: string }> };
  const first = list.agents[0];
  expect(first?.name).toBe("HiBot");
  if (first === undefined) throw new Error("没有默认 Bot");
  return first.id;
}

/**
 * 开一个新会话并让它发一句话——每个会话各挂一条待审批。
 *
 * 为什么不点界面：宿主是**一条一条**等审批的，同会话里第二条消息只会排队；
 * 而切七个会话再逐个回车既慢又容易点到别的会话上。这条请求本身也会一直挂着
 * （回合在等审批），所以故意不 await——只在需要时轮询 /v1/approvals 数条数。
 */
async function startApprovalTurn(base: Bridge, agentId: string, text: string): Promise<void> {
  const created = await api(base).post("/v1/sessions", { agentId });
  expect(created.status).toBe(201);
  const { session } = (await created.json()) as { session: { id: string } };
  void api(base)
    .post(`/v1/sessions/${session.id}/messages`, {
      text,
      clientMessageId: `e2e-notify-${Date.now()}-${Math.round(Math.random() * 1e9)}`,
    })
    .catch(() => undefined);
}

async function pendingCount(base: Bridge): Promise<number> {
  const res = await api(base).get("/v1/approvals");
  const body = (await res.json()) as { approvals?: unknown[] };
  return body.approvals?.length ?? 0;
}

/**
 * 起第二个实例，把深链当命令行参数交给它。
 *
 * 这条路径就是用户双击 hibot:// 链接的现场：新进程拿不到单实例锁，把 argv 转给
 * 已在运行的那个，然后自己退出。所以这里等它退出就够了，不需要 Playwright 接管。
 */
async function spawnSecondInstance(execPath: string, dir: string, url: string): Promise<void> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const child = spawn(execPath, [...electronArgs(dir), url], {
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: dir },
    stdio: "ignore",
  });
  await new Promise<void>((done) => {
    // 没有这条定时器，卡住的子进程会让整条用例拖到 60s 超时，还看不出卡在哪
    const timer = setTimeout(() => {
      child.kill();
      done();
    }, 30_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.once("error", () => {
      clearTimeout(timer);
      done();
    });
  });
}

test("通知设置落在本地存储：默认开着免打扰，关掉之后重启还记得", async () => {
  const dir = makeHome("hibot-e2e-notify-settings-");
  try {
    {
      const { app, win } = await launch(dir, "echo");
      try {
        await win.locator("[data-testid=open-settings]").click();
        await win.getByTestId("settings-nav-notify").click();
        await expect(win.locator("[data-testid=settings-notify]")).toBeVisible({ timeout: 15_000 });

        // 首次启动还没写过任何设置：两个开关都是开
        await expect(win.locator("[data-testid=settings-notify-enabled]")).toBeChecked();
        await expect(win.locator("[data-testid=settings-notify-quiet]")).toBeChecked();
        // 结论行说的是"会发生什么"，不是"哪个勾选框被选中"
        await expect(win.locator("[data-testid=settings-notify-status]")).toContainText(/22:00.08:00/);
        await expect(win.locator("[data-testid=settings-notify-status]")).toContainText("保持安静");

        await win.locator("[data-testid=settings-notify-quiet]").click();
        await expect(win.locator("[data-testid=settings-notify-quiet]")).not.toBeChecked();
        await expect(win.locator("[data-testid=settings-notify-status]")).toContainText("任何时间");
        await expect.poll(() => storedNotify(win), { timeout: 5_000 }).toMatchObject({
          enabled: true,
          quietHours: null,
        });

        // 截图：这块是本轮新写的界面，图比断言更快看出排版有没有崩
        await win.evaluate(() => {
          document.documentElement.dataset["motion"] = "reduced";
        });
        await win.locator("[data-testid=settings-notify]").screenshot({ path: join(SHOT_DIR, "notify-settings.png") });
      } finally {
        await app.close();
      }
    }

    {
      // 同一个 userData 目录 → 本地存储还在；只改内存状态的话这里会退回"开着免打扰"
      const { app, win } = await launch(dir, "echo");
      try {
        await win.locator("[data-testid=open-settings]").click();
        await win.getByTestId("settings-nav-notify").click();
        await expect(win.locator("[data-testid=settings-notify-quiet]")).not.toBeChecked({ timeout: 15_000 });
        await expect(win.locator("[data-testid=settings-notify-status]")).toContainText("任何时间");
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(dir);
  }
});

test("免打扰时段内一条都不弹；关掉免打扰后同一时刻照弹", async () => {
  const dir = makeHome("hibot-e2e-notify-quiet-");
  const gateway = await startGateway();
  const { app, win } = await launch(dir, "");
  try {
    await installFakeNotifications(win);
    await pinClock(win, 23);
    const base = await bridge(win);
    await configureModel(base, gateway.baseURL);
    const agentId = await defaultAgentId(base);

    await startApprovalTurn(base, agentId, "删掉 build 目录");
    await expect.poll(() => pendingCount(base), { timeout: 30_000 }).toBe(1);
    // 审批已经在等着了，但 23:00 在免打扰窗口里：一条通知都不该出现
    await win.waitForTimeout(800);
    expect(await notes(win)).toHaveLength(0);

    // 用户关掉免打扰（设置项本身由上面那条用例验，这里只验策略跟着改）
    await win.evaluate(() => {
      localStorage.setItem("hibot.notify", JSON.stringify({ enabled: true, quietHours: null }));
    });

    await startApprovalTurn(base, agentId, "再删一个目录");
    await expect.poll(() => pendingCount(base), { timeout: 30_000 }).toBe(2);
    await expect.poll(async () => (await notes(win)).length, { timeout: 10_000 }).toBe(1);

    const [note] = await notes(win);
    // 单独一条（不是摘要），正文是审批描述：通知里必须说清"它想干什么"
    expect(note?.tag).not.toBe(SUMMARY_TAG);
    expect(note?.title).toBe("HiBot 需要你");
    expect(note?.body).toContain("rmdir");
  } finally {
    await app.close();
    await gateway.close();
    cleanup(dir);
  }
});

test("一分钟内 7 条待审批：只弹 6 条，第 7 条并成一条摘要", async () => {
  const dir = makeHome("hibot-e2e-notify-burst-");
  const gateway = await startGateway();
  const { app, win } = await launch(dir, "");
  try {
    await installFakeNotifications(win);
    // 12:00：免打扰窗口之外。不钉住的话，半夜跑这轮测试就一条都不会弹
    await pinClock(win, 12);
    const base = await bridge(win);
    await configureModel(base, gateway.baseURL);
    const agentId = await defaultAgentId(base);

    for (let i = 0; i < 7; i += 1) await startApprovalTurn(base, agentId, `删掉 build 目录 ${i}`);
    await expect.poll(() => pendingCount(base), { timeout: 40_000 }).toBe(7);
    await expect.poll(async () => (await notes(win)).length, { timeout: 20_000 }).toBe(7);

    const list = await notes(win);
    const summary = list.filter((note) => note.tag === SUMMARY_TAG);
    const individuals = list.filter((note) => note.tag !== SUMMARY_TAG);

    expect(summary).toHaveLength(1);
    expect(individuals).toHaveLength(6);
    // 摘要说清还剩几条在等：7 条里 6 条已经单独提过，多出来的就是 1 条
    expect(summary[0]?.body).toBe("还有 1 条在等你");
    // 标题与普通通知同一个来源，用户在通知中心里不会以为这是另一个应用
    expect(summary[0]?.title).toBe("HiBot 需要你");
    // 6 条独立通知各有自己的 tag，不会被彼此替换成一条（那是另一种 bug）
    expect(new Set(individuals.map((note) => note.tag)).size).toBe(6);
  } finally {
    await app.close();
    await gateway.close();
    cleanup(dir);
  }
});

test("hibot:// 把已在运行的实例叫到「需要你」；不认识的路径什么都不做", async () => {
  const dir = makeHome("hibot-e2e-notify-deeplink-");
  const { app, win } = await launch(dir, "echo");
  try {
    await expect(win.locator("[data-testid=approvals-panel]")).toHaveCount(0);
    // 第二个实例要用同一个可执行文件：打包后就是应用自己，未打包时是 electron.exe
    const execPath = await app.evaluate(() => process.execPath);

    // 外部输入：不认识的路径不该有任何反应（解析返回 null，主进程什么都不发）
    await spawnSecondInstance(execPath, dir, "hibot://open/unknown");
    await win.waitForTimeout(1_000);
    await expect(win.locator("[data-testid=approvals-panel]")).toHaveCount(0);
    await expect(win.locator(".pill")).toHaveText(/已连接/);

    // 真深链：第二个实例把参数交给已运行的实例，那个实例把窗口叫到前台并打开「需要你」
    await spawnSecondInstance(execPath, dir, "hibot://open/approvals");
    await expect(win.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 20_000 });
  } finally {
    await app.close();
    cleanup(dir);
  }
});
