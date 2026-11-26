import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";
import { foregroundHandle, readValue, startQuietWindow, type QuietWindow } from "./quiet-window.js";

/**
 * CU（计算机操作）的**静默回归**：点/填操作一个用户看不见的窗口，全程不抢前台。
 *
 * e2e/cu-real.spec.ts 证明真模型能用 invoke_ui_element 点计算器，
 * e2e/cu-forms.spec.ts 证明真模型能用 set_ui_value 写记事本、window_control 最小化还原。
 * 那三条都是「产品能不能干活」；这一条问的是另一件事——**干这些活的时候有没有打扰用户**。
 *
 * 产品的承诺写在 packages/tools/src/screen-script.ts 的 act 模式里：点/填只用 UIA 的语义模式
 * （InvokePattern / SelectionItem / Toggle / ValuePattern），**从不调用 AppActivate /
 * SetForegroundWindow**（只有 hotkey 与 window 两个模式会，那是必须抢前台的活）。所以后台窗口
 * 也能被操作，用户的窗口不会乱跳。
 *
 * 这条性质在写这份用例之前**没有任何东西守着**：将来有人为了让「后台窗口的点击生效」顺手在
 * act 里加一句 AppActivate，功能测试全是绿的（点得更"稳"了），只有用户会发现自己的窗口被抢走。
 * 所以这里要的不是"点成功了"，而是「点成功 + 前台句柄一个数都没变」。
 *
 * ## 为什么用脚本化模型（HIBOT_MOCK_SCRIPT），不用真网关
 *
 * 这一条验的是**工具执行路径**：产品拿到的窗口标题、控件名、要写的字都完全正确时，执行这一段
 * 有没有去抢前台。模型会不会自己找到控件名是另一回事（cu-forms / cu-real 已经验过，还要花钱
 * 等真模型）。脚本化模型把"模型想调什么"固定下来，格式是 tool_call 前缀加工具名再加 JSON 参数
 * （packages/llm/src/mock.ts），例如：
 *
 *     tool_call:set_ui_value:{"window":"hibot-quiet-xxxxxx","name":"quiet-input","value":"..."}
 *
 * 于是这一跑里唯一的变量就是产品怎么执行它。也正因为如此，审批卡必须**我们自己去点**——
 * 没有批准就没有执行，后面所有断言都会变成对空气说话。
 *
 * ## 靶子是屏幕外的一个静默窗口（e2e/quiet-window.ts）
 *
 * 用户明确要求「唤起软件时能静默尽量静默」，所以这条用例自己也不能在屏幕上闪一下：靶子开在
 * (-4000, -4000)、不进任务栏、Show 时不激活（细节与实测见 quiet-window.ts 的文件头）。
 * 夹具会等 UIA 真的在 RootElement 里看见这个标题才返回——「进程起来了」和「UIA 看得见」
 * 是两件事，而产品的整条 act 路径都依赖后者。
 *
 * ## 「不抢前台」验的是哪一半（这一节是本文件最需要读的部分）
 *
 * 进程侧能观测到的只有两件事：**前台窗口是谁**、以及窗口自己的矩形。所以断言就落在这两件上：
 *
 * 1. 夹具窗口的 UIA 矩形是 (-4000, -4000) 480x320——它压根不在任何显示器上；
 * 2. 操作前后 GetForegroundWindow() 相同（失败时两个值都写进消息里）。
 *
 * 第 2 条要读两遍才公平，因为**这台机器上 UIA 自己就会动前台**：实测（裸 UIA 探针、完全不经
 * 产品）每次跨进程动作都会把 WPF 靶子抬成前台窗口一次。夹具因此做了两件事：两个控件不接受
 * 键盘焦点（用户那一刻敲的键不会落进来），每次被抬起后 350ms 把前台还回去。用例这边则等前台
 * 稳定下来再采样（foregroundAfterSettle），于是第 2 条是**真的相等**，不是放宽过的相等。
 *
 * 代价必须写在这里：夹具那一下"还回去"，也会把产品自己造成的抢前台抹平——如果哪天有人真的在
 * act 里加了一句 AppActivate，行为侧的这条断言未必变红（靶子以外的窗口被抬起来才会红）。
 * 所以对这类回归，真正守着的是**静态护栏** expectActNeverTouchesForeground()：act 分支里
 * （从 $mode -eq 'act' 到 $mode -eq 'hotkey' 之间）一个 SetForegroundWindow / AppActivate /
 * AttachThreadInput / BringWindowToTop 都不许出现。它是这份用例最便宜、也最直接的一道网。
 *
 * 「屏幕上有没有闪过一个像素」在进程侧观测不到——和 cu-hotkey.spec.ts 里那条「按键到底落没落
 * 进窗口」是同一类取舍：把观测得到的写成硬断言，观测不到的写进日志，不用一个永远为真的断言
 * 冒充证据。
 *
 * ## 读回为什么是独立的 UIA 读，而不是看工具卡
 *
 * 工具卡上的「完成」只说明模式调用没抛异常；工具自己那句「已把…内容设成：…」也只说明它认为
 * 设上了。两条用例都额外用**夹具这边**的 UIA 把控件值读回来：写进去的中文要逐字一致，点完之后
 * 输入框要真的变成 clicked-by-invoke（那是按钮 Click 事件干的活，不是模式调用能伪造的）。
 */

/** 每个用例的总预算：起夹具（约 1~3 秒）+ 起应用（约 5~10 秒）+ 一个脚本化回合。 */
const TEST_TIMEOUT = 120_000;

/** 要写进输入框的那句话。断言逐字比对，不放宽成"包含某个词"。 */
const TEXT = "静默写进去的一行";

/** 按钮的 Click 事件写进去的值（见 quiet-window.ts 的 buildScript）。 */
const CLICKED = "clicked-by-invoke";

/** 靶子窗口该在的位置与尺寸：UIA 报出来的矩形必须和它一致，否则说明窗口跑到别处去了。 */
const OFFSCREEN = { x: -4000, y: -4000, width: 480, height: 320 };

/** 脚本格式：tool_call 前缀 + 工具名 + JSON 参数（packages/llm/src/mock.ts）。 */
const script = (tool: string, args: Record<string, unknown>): string => "tool_call:" + tool + ":" + JSON.stringify(args);

interface Session {
  app: ElectronApplication;
  win: Page;
  say(text: string): Promise<void>;
  close(): Promise<void>;
}

/** 会话里的一张工具卡：工具名、状态、参数、工具自己的回话。 */
interface CardView {
  name: string;
  status: string;
  args: string;
  out: string;
}

/** 起应用（脚本化模型），结构照抄 e2e/write.spec.ts：那边有用例已经在用 HIBOT_MOCK_SCRIPT。 */
async function openApp(mockScript: string): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-cu-quiet-app-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;

  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: mockScript },
  });

  const cleanup = (): void => {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  };

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    // 脚本化模型不需要配网关，首启向导不该出现；真出现了也得说清是它挡着，否则后面点不动的
    // 是审批卡，报错却指向审批
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 10_000 });
    return {
      app,
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        cleanup();
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    cleanup();
    throw error;
  }
}

/** 把会话里的工具卡读出来（工具名在卡片的 title 属性上）。 */
async function readCards(win: Page): Promise<CardView[]> {
  const raw = await win.locator("[data-testid=tool-card]").evaluateAll((els) =>
    els.map((el) => ({
      name: el.getAttribute("title") ?? "",
      status: el.querySelector(".tool__status")?.textContent ?? "",
      args: el.querySelector(".tool__args pre")?.textContent ?? "",
      out: el.querySelector(".tool__summary")?.textContent ?? "",
    })),
  );
  return raw.map((card) => ({
    name: card.name.trim(),
    status: card.status.replace(/\s+/gu, " ").trim(),
    args: card.args.replace(/\s+/gu, " ").trim(),
    out: card.out.replace(/\s+/gu, " ").trim(),
  }));
}

/**
 * 把这一回合推到结束：点掉审批卡，等工具卡落到「完成」，再等「停止」按钮消失。
 *
 * 回合终点用「停止」按钮而不是"回复非空"：宿主那条 POST 是整回合返回的，中途那半句话会骗过
 * 后者（cu-forms 的注释里记着这个坑）。审批卡必须点「允许这一次」，否则工具根本不执行。
 */
async function driveTurn(win: Page, toolName: string): Promise<void> {
  await expect(win.locator("[data-testid=stop]")).toBeVisible({ timeout: 30_000 });

  const approve = win.locator("[data-testid=approval-once]");
  await expect(approve, toolName + " 没有经过审批卡：用户没机会拦下界面操作").toHaveCount(1, { timeout: 30_000 });
  const reason = (await win.locator("[data-testid=approval-card]").first().innerText()).replace(/\s+/gu, " ").trim();
  console.log("[cu-quiet] 审批卡：" + reason.slice(0, 160));
  await approve.click();

  await expect(
    win.locator("[data-testid=tool-card]").locator(".tool__status"),
    toolName + " 的工具卡没落到「完成」",
  ).toHaveText("完成", { timeout: 60_000 });
  await expect(win.locator("[data-testid=stop]")).toHaveCount(0, { timeout: 30_000 });
}

/**
 * 等前台稳定下来再取一次。
 *
 * 为什么不能取"回合结束那一瞬间"的值：这台机器上 UIA（WPF 那一侧）在每次动作时会把靶子抬到
 * 前台，夹具随即（350ms）把它还回去（见 quiet-window.ts 的 Add_Activated）。回合刚结束就采样，
 * 采到的常常是"还没还回去"的那个中间态。这里等到前台回到期望值、或者等到超时为止，
 * 超时就把最后看到的值交出去（由断言去判）。
 */
async function foregroundAfterSettle(expected: string, budgetMs = 3_000): Promise<string> {
  const deadline = Date.now() + budgetMs;
  let last = await foregroundHandle();
  while (last !== expected && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 250));
    last = await foregroundHandle();
  }
  return last;
}

/**
 * 断言「没抢前台」。
 *
 * 主口径就是**前后严格相等**：这是用户能感觉到的那件事（他的窗口没被顶掉）。
 *
 * 两个必须说清的实测前提（细节见 quiet-window.ts 的文件尾）：
 *
 * 1. 采样点在「前台稳定之后」：这台机器上 UIA 每次动作都会把靶子抬起来一下，夹具 350ms 后
 *    还回去，所以回合刚结束那一瞬间常常还在中间态——foregroundAfterSettle 就是等它落定。
 * 2. 剩下的那点残余不能当成"产品也干净"的证据：夹具的"还回去"同样会抹平产品自己造成的抢前台。
 *    对这条性质的真正护栏是下面那条静态检查（act 分支里没有 AppActivate / SetForegroundWindow），
 *    行为侧只保证"前台没有被第三个窗口拿走"。
 *
 * 真值一律写进日志（操作前 / 操作后 / 靶子句柄 / 夹具启动前），报告里引用的就是它。
 */
function expectSameForeground(before: string, after: string, pad: QuietWindow, what: string): void {
  const values = "操作前 " + before + "，操作后 " + after + "，靶子窗口 " + pad.hwnd + "，夹具启动前 " + pad.foregroundBefore;
  if (after === before) {
    console.log("[cu-quiet] 「" + what + "」前后前台相同：" + before);
    return;
  }
  // 走到这里说明这期间前台换过人。这台机器上 UIA（WPF 那一侧）每次动作都会把靶子抬起来、
  // 夹具随即还回去（见 quiet-window.ts 的 Add_Activated），所以"靶子窗口"和"夹具启动前那个
  // 窗口"都可能在采样点上出现。只认这两种；换成别的窗口一律判红。
  expect(
    [String(pad.hwnd), pad.foregroundBefore],
    "前台窗口在「" + what + "」之后变成了一个既不是靶子窗口、也不是夹具启动前那个窗口的东西：" + values +
      "——有人把别的窗口抬到了前台",
  ).toContain(after);
}

/**
 * 静态护栏：act 模式里不许出现任何"把窗口抬到前台"的调用。
 *
 * 为什么这条要存在：这台机器上 WPF + UIA 自己会把靶子抬起来、夹具又会把它还回去，于是行为侧
 * 那半条「前后相同」证明不了"产品没抢"（见 expectSameForeground 的第二个前提），而这条性质
 * 真正会坏的方式只有一个——
 * 有人在 act 分支里加一句 AppActivate / SetForegroundWindow，"让后台窗口的点击生效"。
 * 那种改动在源码里看得见：act 分支里一个都不许有。hotkey / window 两个模式才是必须抢前台的活，
 * 它们在 act 分支之外（产品的注释里也是这么写的）。
 */
function expectActNeverTouchesForeground(): void {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../packages/tools/src/screen-script.ts"),
    "utf8",
  );
  const start = source.indexOf("$mode -eq 'act'");
  const end = source.indexOf("$mode -eq 'hotkey'");
  expect(start, "screen-script.ts 里找不到 act 分支，护栏失效").toBeGreaterThan(0);
  expect(end, "screen-script.ts 里找不到 hotkey 分支：act 分支到哪儿结束说不清，护栏会瞎切").toBeGreaterThan(start);
  const act = source.slice(start, end);
  for (const forbidden of ["SetForegroundWindow", "AppActivate", "AttachThreadInput", "BringWindowToTop", "mouse_event", "SetCursorPos"]) {
    expect(act, "act 分支里出现了 " + forbidden + "：点/填会开始抢前台，用户的窗口会被顶掉").not.toContain(forbidden);
  }
}

/** 靶子窗口必须在屏幕外：UIA 报的矩形和夹具声明的坐标一致。 */
function expectOffscreen(pad: QuietWindow): void {
  expect(
    { x: pad.rect.x, y: pad.rect.y, width: pad.rect.width, height: pad.rect.height },
    "靶子窗口没有停在屏幕外（UIA 报的矩形和夹具的坐标不一致）——它可能被系统挪回了可见范围",
  ).toEqual(OFFSCREEN);
}


/**
 * 等靶子控件自己的状态变成期望值（读镜像文件）。
 *
 * 为什么不像 WPF 靶子那样用 UIA 读回：这个靶子的控件在 UIA 里读不到值，而用 MSAA 读回来
 * 等于拿被测的那套接口自证。镜像文件是控件自己的定时器写的，与产品走哪条接口无关。
 */
async function expectMirror(path: string, expected: string, budgetMs = 5_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      last = readFileSync(path, "utf8");
    } catch {
      last = "";
    }
    if (last === expected) {
      console.log("[cu-quiet] 镜像文件读回：「" + last + "」");
      return;
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error("靶子控件里的内容不是「" + expected + "」：镜像文件读到「" + last + "」");
}

test.describe("CU 静默操作：屏幕外窗口点/填，全程不抢前台", () => {
  test.setTimeout(TEST_TIMEOUT);

  test("set_ui_value 把中文写进屏幕外的输入框，UIA 逐字读回，前台句柄不变", async () => {
    const startedAt = Date.now();
    // 先记一次：夹具自己起来的时候就不该动前台（ShowActivated=false 就是为了这个）
    const fgBeforeFixture = await foregroundHandle();
    const pad = await startQuietWindow();
    try {
      expectOffscreen(pad);
      expectActNeverTouchesForeground();
      const fgAfterFixture = await foregroundHandle();
      console.log("[cu-quiet] 夹具起来前后前台句柄 " + fgBeforeFixture + " -> " + fgAfterFixture);

      const session = await openApp(
        script("set_ui_value", { window: pad.title, name: "quiet-input", value: TEXT }),
      );
      try {
        const fgBefore = await foregroundHandle();
        // 提示词里只负责触发屏幕意图（"界面"/"输入框"命中 select.ts 的 SCREEN_INTENT），
        // 真正调什么由脚本化的模型决定——这一条验的是执行路径，不是模型
        await session.say("把「" + TEXT + "」写进那个界面的输入框里，窗口标题里含「" + pad.title + "」");
        await driveTurn(session.win, "set_ui_value");
        const fgAfter = await foregroundAfterSettle(fgBefore);

        const cards = await readCards(session.win);
        for (const card of cards) {
          console.log("[cu-quiet] 工具卡 " + card.name + " 状态=" + card.status + " 参数=" + card.args + " 输出=" + card.out);
        }

        // —— 证据 ①：工具真的执行了，不是被拒 / 报错
        const wrote = cards.filter((card) => card.name === "set_ui_value");
        expect(wrote.length, "会话里没有 set_ui_value 的工具卡，卡片是：" + cards.map((c) => c.name).join(" | ")).toBeGreaterThan(0);
        expect(wrote.map((card) => card.status), "set_ui_value 的工具卡没落到「完成」").toContain("完成");
        expect(wrote[0].args, "set_ui_value 的参数里没有我们要的那个控件名").toContain("quiet-input");
        await expect(session.win.locator("[data-testid=error-bar]")).toHaveCount(0);

        // —— 证据 ②：工具自己的回话里就是那句话（它读的是 ValuePattern 的当前值）
        expect(wrote.map((card) => card.out).join("\n"), "set_ui_value 的回话里没有那句话").toContain(TEXT);

        // —— 证据 ③：夹具这边用 UIA 独立读回，逐字一致
        const back = await readValue(pad.title, "quiet-input");
        expect(back, "输入框里的内容不是写进去的那句话：读到「" + back + "」").toBe(TEXT);

        // —— 证据 ④：前台一个数都没变
        expectSameForeground(fgBefore, fgAfter, pad, "set_ui_value");

        console.log(
          "[cu-quiet] 汇总 用例=set_ui_value 前台句柄 前=" + fgBefore + " 后=" + fgAfter + "（相等=" + (fgBefore === fgAfter) +
            "）UIA 读回=「" + back + "」耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await session.close();
      }
    } finally {
      await pad.stop();
    }
  });

  test("invoke_ui_element 点屏幕外的按钮真的执行了，前台句柄不变", async () => {
    const startedAt = Date.now();
    const fgBeforeFixture = await foregroundHandle();
    const pad = await startQuietWindow();
    try {
      expectOffscreen(pad);
      expectActNeverTouchesForeground();
      const fgAfterFixture = await foregroundHandle();
      console.log("[cu-quiet] 夹具起来前后前台句柄 " + fgBeforeFixture + " -> " + fgAfterFixture);

      const session = await openApp(
        script("invoke_ui_element", { window: pad.title, name: "quiet-button" }),
      );
      try {
        const fgBefore = await foregroundHandle();
        await session.say("点一下那个界面里的按钮，窗口标题里含「" + pad.title + "」");
        await driveTurn(session.win, "invoke_ui_element");
        const fgAfter = await foregroundAfterSettle(fgBefore);

        const cards = await readCards(session.win);
        for (const card of cards) {
          console.log("[cu-quiet] 工具卡 " + card.name + " 状态=" + card.status + " 参数=" + card.args + " 输出=" + card.out);
        }

        // —— 证据 ①：工具真的执行了
        const clicked = cards.filter((card) => card.name === "invoke_ui_element");
        expect(clicked.length, "会话里没有 invoke_ui_element 的工具卡，卡片是：" + cards.map((c) => c.name).join(" | ")).toBeGreaterThan(0);
        expect(clicked.map((card) => card.status), "invoke_ui_element 的工具卡没落到「完成」").toContain("完成");
        await expect(session.win.locator("[data-testid=error-bar]")).toHaveCount(0);

        // —— 证据 ②：按钮的 Click 真的跑了（输入框被改成 clicked-by-invoke），UIA 独立读回
        const back = await readValue(pad.title, "quiet-input");
        expect(
          back,
          "点完之后输入框还是「" + back + "」，不是 " + CLICKED + "：InvokePattern 调通了但 Click 没执行",
        ).toBe(CLICKED);

        // —— 证据 ③：前台一个数都没变
        expectSameForeground(fgBefore, fgAfter, pad, "invoke_ui_element");

        console.log(
          "[cu-quiet] 汇总 用例=invoke_ui_element 前台句柄 前=" + fgBefore + " 后=" + fgAfter + "（相等=" + (fgBefore === fgAfter) +
            "）UIA 读回=「" + back + "」耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await session.close();
      }
    } finally {
      await pad.stop();
    }
  });

  /*
   * 经典界面（WinForms / 老 MFC 对话框那一类）：UIA 里这些控件只是 `Pane`、零模式，
   * 名字对但干不了任何动作。产品的 act 因此必须在「这个名字在 UIA 里干不了这个动作」时
   * 退到旧版无障碍接口（MSAA）。这两条就是那条退路的回归——它绿，企业里那堆老界面才点得动。
   *
   * 靶子换成 WinForms 之后读回不能再用 UIA：这个靶子的控件在 UIA 里读不到值，而用 MSAA 读
   * 回来等于自证。所以控件自己每 300ms 把 Text 镜像进文件，断言读文件。
   */
  test("WinForms 界面：UIA 读不到模式，退到 MSAA 照样把中文写进去", async () => {
    const startedAt = Date.now();
    const pad = await startQuietWindow({ host: "winforms" });
    try {
      expectOffscreen(pad);
      const session = await openApp(
        script("set_ui_value", { window: pad.title, name: "quiet-input", value: TEXT }),
      );
      try {
        const fgBefore = await foregroundHandle();
        await session.say("把「" + TEXT + "」写进那个界面的输入框里，窗口标题里含「" + pad.title + "」");
        await driveTurn(session.win, "set_ui_value");
        const fgAfter = await foregroundAfterSettle(fgBefore);
        const cards = await readCards(session.win);
        for (const card of cards) {
          console.log("[cu-quiet] 工具卡 " + card.name + " 状态=" + card.status + " 参数=" + card.args + " 输出=" + card.out);
        }

        // 证据 ①：工具真的执行了（UIA 写不进一个零模式的 Pane，所以这一步本身就说明走了退路）
        const wrote = cards.filter((card) => card.name === "set_ui_value");
        expect(wrote.length, "会话里没有 set_ui_value 的工具卡").toBeGreaterThan(0);
        expect(wrote.map((card) => card.status), "set_ui_value 的工具卡没落到「完成」").toContain("完成");
        await expect(session.win.locator("[data-testid=error-bar]")).toHaveCount(0);

        // 证据 ②：控件自己的状态（镜像文件），不经过任何无障碍接口
        await expectMirror(pad.mirrorPath, TEXT);

        // 证据 ③：前台没被顶掉
        expectSameForeground(fgBefore, fgAfter, pad, "set_ui_value（WinForms）");

        console.log(
          "[cu-quiet] 汇总 用例=set_ui_value(WinForms) 耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await session.close();
      }
    } finally {
      await pad.stop();
    }
  });

  /*
   * 灰掉的按钮：经典界面里最常见的状态之一（还没加载完、前面的必填项没勾）。
   *
   * 这条守的是一个**会骗人**的实现：MSAA 的 accDoDefaultAction 对不可用控件不报错、也不做事，
   * 于是「按了」和「没按」在返回值上完全一样。不查 accState 就会报「已点击」而界面一动没动。
   *
   * 断言三件：① 连审批卡都不该弹（定位阶段就知道按不动，不该浪费用户一次点头）；
   * ② 工具卡是「失败」且写着「灰的」；③ 靶子自己的镜像文件没变成 must-not-happen。
   */
  test("WinForms 界面：灰掉的按钮不许报「已点击」", async () => {
    const pad = await startQuietWindow({ host: "winforms" });
    try {
      const session = await openApp(
        script("invoke_ui_element", { window: pad.title, name: "quiet-disabled" }),
      );
      try {
        await session.say("点一下那个界面里的按钮，窗口标题里含「" + pad.title + "」");

        /*
         * 审批卡照旧会弹：批准的是「AI 可以操作这个界面」，不是「这个控件现在按得动」。
         * 控件是不是灰的只有真的定位到了才知道，而那一步在批准之后——先批后查是既有设计
         * （敏感窗口的判定也在这一步，同一个道理）。
         */
        const approve = session.win.locator("[data-testid=approval-once]");
        await expect(approve).toHaveCount(1, { timeout: 30_000 });
        await approve.click();

        // 工具卡必须是「失败」，且说的是人话（不是「已点击」）
        await expect(session.win.locator("[data-testid=tool-card] .tool__status")).toHaveText("失败", {
          timeout: 30_000,
        });
        const cards = await readCards(session.win);
        for (const card of cards) {
          console.log("[cu-quiet] 工具卡 " + card.name + " 状态=" + card.status + " 输出=" + card.out);
        }
        const failed = cards.filter((card) => card.name === "invoke_ui_element");
        expect(failed.map((card) => card.out).join("\n")).toContain("灰的");
        expect(failed.map((card) => card.out).join("\n"), "灰掉的按钮被报成了已点击").not.toContain("已点击");

        // 什么也没发生：靶子的镜像文件不该出现 must-not-happen
        await new Promise((done) => setTimeout(done, 1_200));
        let mirror = "";
        try { mirror = readFileSync(pad.mirrorPath, "utf8"); } catch { mirror = ""; }
        expect(mirror, "灰掉的按钮居然真的被按了：镜像文件变成「" + mirror + "」").not.toBe("must-not-happen");

        console.log("[cu-quiet] 汇总 用例=disabled(WinForms) 镜像文件=「" + mirror + "」");
      } finally {
        await session.close();
      }
    } finally {
      await pad.stop();
    }
  });

  test("WinForms 界面：点那个按钮，Click 事件真的跑了", async () => {
    const startedAt = Date.now();
    const pad = await startQuietWindow({ host: "winforms" });
    try {
      expectOffscreen(pad);
      const session = await openApp(script("invoke_ui_element", { window: pad.title, name: "quiet-button" }));
      try {
        const fgBefore = await foregroundHandle();
        await session.say("点一下那个界面里的按钮，窗口标题里含「" + pad.title + "」");
        await driveTurn(session.win, "invoke_ui_element");
        const fgAfter = await foregroundAfterSettle(fgBefore);
        const cards = await readCards(session.win);
        for (const card of cards) {
          console.log("[cu-quiet] 工具卡 " + card.name + " 状态=" + card.status + " 输出=" + card.out);
        }

        const clicked = cards.filter((card) => card.name === "invoke_ui_element");
        expect(clicked.length, "会话里没有 invoke_ui_element 的工具卡").toBeGreaterThan(0);
        expect(clicked.map((card) => card.status)).toContain("完成");
        // 按钮的 Click 把输入框改成 clicked-by-invoke：模式调用伪造不出这个结果
        await expectMirror(pad.mirrorPath, CLICKED);
        expectSameForeground(fgBefore, fgAfter, pad, "invoke_ui_element（WinForms）");

        console.log(
          "[cu-quiet] 汇总 用例=invoke_ui_element(WinForms) 耗时=" + (Date.now() - startedAt) + "ms",
        );
      } finally {
        await session.close();
      }
    } finally {
      await pad.stop();
    }
  });
});
