import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 窄窗抽屉与高缩放的验收（M2 HIB-151 / HIB-152）。
 *
 * 这几条只有真渲染器验得出来：媒体查询看的是 CSS 像素，而"窗口被拖窄"和
 * "系统缩放 150%"在渲染器眼里是同一件事（后者就是前者的 CSS 像素变少）。
 * 尺寸由 CDP 的布局视口覆盖给出，理由见下面 resizeTo 的注释。
 *
 * 断言只挑"错了就一定看得出来"的量：抽屉的 x 坐标、文档的 scrollWidth、正文的宽度。
 * 好看与否看不出来，所以窄窗那张图留在 .tmp/responsive-drawer-820.png 给人眼过一遍。
 */

interface Session {
  win: Page;
  close(): Promise<void>;
}

async function openApp(): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-responsive-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    // 无头窗口里 CSS 动画与过渡不推进（见 shot.spec.ts 的同一条说明）。
    // 抽屉是靠 transform 滑进来的，过渡停住就永远停在 -100%，
    // 那样下面按位置断言等于在测"动画推没推进"，而不是布局对不对。
    await win.addStyleTag({
      content: "*,*::before,*::after{animation:none!important;transition:none!important}",
    });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return {
      win,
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
    await app.close().catch(() => {});
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
    throw error;
  }
}

/**
 * 把页面的布局视口改成指定尺寸（第三种参数是设备像素比，用来模拟系统缩放）。
 *
 * 走 CDP 的 setDeviceMetricsOverride 而不是主进程 setBounds：
 * 无头窗口（HIBOT_HEADLESS=1）从不 show()，窗口尺寸在这条路径上不一定真会下发到渲染器，
 * innerWidth 就可能停在 1280——那样下面每一条断言都在测一个错的宽度，而且是绿的。
 * 这层覆盖改的正是渲染器眼里的布局视口：媒体查询、getBoundingClientRect、点击坐标全都认它，
 * 和用户拖窗口 / 系统缩放 125%~150% 是同一个机制（缩放就是把 CSS 视口压小）。
 */
async function resizeTo(
  win: Page,
  width: number,
  height: number,
  deviceScaleFactor = 1,
): Promise<void> {
  const cdp = await win.context().newCDPSession(win);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor,
    mobile: false,
  });
  // 确认真的生效：没生效时错误只有"断言不过"，看不出是尺寸没变还是样式写错了。
  // 留 1px 容差：设备像素比不是 1 时视口会取整，853 可能落成 852
  await expect
    .poll(() => win.evaluate((w) => Math.abs(window.innerWidth - w) <= 1, width))
    .toBe(true);
}

/**
 * 左栏当前的屏幕位置。
 *
 * 用 getBoundingClientRect 而不是 locator.boundingBox()：后者对 visibility: hidden
 * 的元素直接返回 null，而抽屉"收起"的状态恰恰就是把它藏起来之后量出来的坐标。
 */
function sidebarBox(win: Page): Promise<{ x: number; width: number }> {
  return win.evaluate(() => {
    const box = document.querySelector(".sidebar")?.getBoundingClientRect();
    return { x: box?.x ?? Number.NaN, width: box?.width ?? 0 };
  });
}

test("窄窗 820×700：左栏收成抽屉，按钮打开、遮罩收起", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await resizeTo(win, 820, 700);

    const toggle = win.locator("[data-testid=sidebar-toggle]");
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // 收起时不是 display: none，而是滑出屏幕：宽度还在、x 为负——
    // 这正是"滑进来"的前提，也顺便说明左栏没有从布局里消失
    const closed = await sidebarBox(win);
    expect(closed.width).toBeGreaterThan(0);
    expect(closed.x).toBeLessThan(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.poll(async () => (await sidebarBox(win)).x).toBeGreaterThanOrEqual(0);
    expect((await sidebarBox(win)).width).toBeCloseTo(264, 0);

    // 焦点要真的进了抽屉：否则读屏用户不知道它开了，接下来的 Tab 也从抽屉外面开始。
    // 用 poll：焦点是在 effect 里移的，落在提交之后，不是同步的
    await expect.poll(() => win.evaluate(() => document.activeElement?.className)).toContain("sidebar");

    await win.screenshot({ path: resolve(__dirname, "../.tmp/responsive-drawer-820.png") });

    // 点遮罩收起（遮罩在对话区之上：抽屉 z-index 2、遮罩 1、正文没有 z-index）
    await win.locator(".workspace__scrim").click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.poll(async () => (await sidebarBox(win)).x).toBeLessThan(0);

    // 焦点还回那颗开关。抽屉此时 visibility: hidden，焦点留在里面等于凭空消失
    await expect
      .poll(() => win.evaluate(() => document.activeElement?.getAttribute("data-testid")))
      .toBe("sidebar-toggle");

    // Esc 是键盘用户关抽屉的主路径
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await win.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    /*
     * 但 Esc 的第一优先级是输入框里的草稿：清掉草稿，抽屉留着。
     * 顺手把抽屉一起关掉，用户正在写的那句话就跟着界面上的一大块消失了。
     * 这一条走的是 composer 自己的 onKeyDown（preventDefault），抽屉的监听挂在冒泡阶段，
     * 看到的 defaultPrevented 已经是 true —— 分层就是这么分工的。
     */
    await toggle.click();
    const composer = win.locator("[data-testid=composer]");
    await composer.fill("帮我看看这个接口");
    await win.keyboard.press("Escape");
    await expect(composer).toHaveValue("");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    // 720 是窗口的下限（main/index.ts 的 minWidth）：到这儿也不能横向溢出，
    // 顶栏一样要有那颗开关——再窄就没有别的入口能回到 Bot 列表了
    await resizeTo(win, 720, 700);
    await expect(toggle).toBeVisible();
    const doc = await win.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(doc.scrollWidth).toBeLessThanOrEqual(doc.clientWidth);
  } finally {
    await session.close();
  }
});

test("宽窗 1280×820：抽屉按钮不存在，左栏常驻；从窄窗拉回来也不残留遮罩", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 开箱就是 1280×820（main/index.ts 的默认尺寸）
    await expect(win.locator("[data-testid=sidebar-toggle]")).toBeHidden();
    await expect(win.locator(".workspace__scrim")).toHaveCount(0);
    const base = await sidebarBox(win);
    expect(base.x).toBe(0);
    // 常驻形态是左栏自己的 232（见 10-layout.css），不是抽屉的 264：宽窗没被窄窗规则污染
    expect(base.width).toBeCloseTo(232, 0);

    // 先缩窄、把抽屉打开，再拉宽：宽窗不该被"残留的抽屉状态"弄坏
    await resizeTo(win, 820, 700);
    await win.locator("[data-testid=sidebar-toggle]").click();
    await expect.poll(async () => (await sidebarBox(win)).x).toBeGreaterThanOrEqual(0);

    await resizeTo(win, 1280, 820);
    await expect(win.locator("[data-testid=sidebar-toggle]")).toBeHidden();
    /*
     * 拉宽过 900px 时抽屉状态要被清掉（App 里那条 matchMedia effect），
     * 所以遮罩是从 DOM 里消失，而不只是被 CSS 藏起来。
     *
     * 一开始这里写的是"遮罩还在 DOM 里但不可见"——那版行为有个真实缺陷：
     * 用户拉宽又缩窄回去，抽屉会自己又弹出来，他刚才明明没点开过。
     */
    await expect(win.locator(".workspace__scrim")).toHaveCount(0);
    const restored = await sidebarBox(win);
    expect(restored.x).toBe(0);
    expect(restored.width).toBeCloseTo(232, 0);
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible();
  } finally {
    await session.close();
  }
});

test("900×700 与 150% 缩放：页面与顶栏都不出现横向溢出", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await resizeTo(win, 900, 700);

    const overflow = await win.evaluate(() => {
      const doc = document.documentElement;
      const bar = document.querySelector(".topbar");
      return {
        clientWidth: doc.clientWidth,
        scrollWidth: doc.scrollWidth,
        topbarClient: bar?.clientWidth ?? 0,
        topbarScroll: bar?.scrollWidth ?? 0,
      };
    });

    // 900 是常驻形态的起点（媒体查询在 max-width: 899px 收抽屉），不是抽屉：
    // 边界上两条规则不能同时成立，否则 900px 那一刻谁生效取决于书写顺序
    await expect(win.locator("[data-testid=sidebar-toggle]")).toBeHidden();
    // 顶栏里塞不下时，溢出的部分会一路把文档撑宽（按钮被挤出窗口就是这么来的）
    expect(overflow.topbarScroll).toBeLessThanOrEqual(overflow.topbarClient);
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    /*
     * 125%/150% 缩放下 1280 的窗口只有 853 个 CSS 像素——抱怨"按钮被切掉"的就是这一档。
     * 设备像素比改成 1.5、CSS 视口跟着变小，和真机缩放走的是同一条路；
     * 这里多验一件最疼的事：顶栏最后一颗按钮必须完整落在窗口里，不能被挤出右边界。
     */
    await resizeTo(win, 853, 640, 1.5);
    const zoomed = await win.evaluate(() => {
      const doc = document.documentElement;
      const bar = document.querySelector(".topbar");
      const settings = document.querySelector("[data-testid=open-settings]")?.getBoundingClientRect();
      return {
        clientWidth: doc.clientWidth,
        scrollWidth: doc.scrollWidth,
        topbarClient: bar?.clientWidth ?? 0,
        topbarScroll: bar?.scrollWidth ?? 0,
        settingsRight: settings?.right ?? Number.NaN,
      };
    });
    expect(zoomed.topbarScroll).toBeLessThanOrEqual(zoomed.topbarClient);
    expect(zoomed.scrollWidth).toBeLessThanOrEqual(zoomed.clientWidth);
    expect(zoomed.settingsRight).toBeLessThanOrEqual(zoomed.clientWidth);
  } finally {
    await session.close();
  }
});

test("1440 宽：正文限宽 760 并居中，一行字不横跨整屏", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await resizeTo(win, 1440, 820);

    // 消息列只在有消息时才渲染，先说一句话把它逼出来
    await win.locator("[data-testid=composer]").fill("先收个尾，看看宽屏下行宽对不对");
    await win.locator("[data-testid=composer]").press("Enter");
    const thread = win.locator("[data-testid=thread]");
    await expect(thread).toBeVisible({ timeout: 20_000 });

    // 居中是相对"正文列"（.chat，左栏右边那一块）说的，不是相对整窗：
    // 拿 viewport 比会把左栏那 220px 算成一侧留白，这条断言就永远是红的
    const box = await thread.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const column = el.parentElement?.getBoundingClientRect();
      return {
        width: rect.width,
        leftGap: rect.left - (column?.left ?? 0),
        rightGap: (column?.right ?? 0) - rect.right,
        viewport: window.innerWidth,
      };
    });

    expect(box.width).toBeLessThanOrEqual(800);
    // 居中：左右留白之差不超过 2px（像素取整）
    expect(Math.abs(box.leftGap - box.rightGap)).toBeLessThanOrEqual(2);
    // 1440 的窗口里一行字只占一半多点：超过了说明限宽没生效
    expect(box.width).toBeLessThan(box.viewport * 0.6);
  } finally {
    await session.close();
  }
});
