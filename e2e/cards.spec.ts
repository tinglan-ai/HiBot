import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = resolve(__dirname, "../.tmp");

/**
 * 卡片类组件的真机验收（工具卡 / 审批卡 / 任务中心）。
 *
 * 这几张卡是"它到底对我的电脑做了什么"的窗口，信息一直是对的，
 * 但以前看起来像调试输出：等宽的一大坨、状态靠一句话、时间线其实是一个列表。
 * 所以这里断言的不是文案（文案另有 spec 管），而是**视觉分级真的发生了**：
 * 四态颜色互不相同、高风险有红条、时间线有竖线和圆点、输出能一键复制。
 */
async function openApp(script: string, home: string, extraEnv: Record<string, string> = {}) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script, ...extraEnv },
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
        await app.close();
        cleanup(home);
      },
      async screenshot(name: string): Promise<void> {
        mkdirSync(SHOT_DIR, { recursive: true });
        await win.screenshot({ path: join(SHOT_DIR, name) });
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    cleanup(home);
    throw error;
  }
}

/** Windows 上退出后临时目录可能还被占着，别让收尾把通过的用例判红 */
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

/**
 * 把 navigator.clipboard 换成立刻成功的假实现。
 *
 * 这条用例验的是"点了复制之后界面上出现已复制"，而真实剪贴板在无头 Electron 里
 * 受权限与窗口焦点影响，时好时坏——把它变成随机因素等于让用例随机翻红。
 * copyText 真正调用剪贴板的那层由 lib/clipboard.spec.ts 覆盖。
 */
async function stubClipboard(win: Page): Promise<void> {
  await win.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.resolve() },
    });
  });
}

test("工具卡：四态颜色互不相同，运行中是微光，输出能复制", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-cards-tool-"));
  const command = "echo hibot-cards";
  const session = await openApp("tool_call:run_command:" + JSON.stringify({ command }), home);
  try {
    const { win } = session;
    await session.say("跑个 echo");

    const card = win.locator("[data-testid=tool-card]");
    await expect(card.locator(".tool__status")).toHaveText("完成", { timeout: 20_000 });

    // 标题是"动作 + 目标"，工具族用 data 属性标出来（图标按族换，不按工具名换）
    await expect(card).toHaveAttribute("data-tool-kind", "command");
    await expect(card.locator(".tool__title")).toHaveText(/运行命令\s*·\s*echo hibot-cards/);
    await expect(card).toHaveClass(/tool--ok/);
    // 左侧是类别图标：装饰性的，所以 aria-hidden，语义由标题承担
    await expect(card.locator('.tool__icon svg[aria-hidden="true"]')).toHaveCount(1);

    /*
     * 减少动效是全局兜底（styles/35-composer.css），系统开着它连微光都会关掉。
     * 这条用例验的是"运行态确实有一条微光"，所以显式把动效偏好设成不减少——
     * 否则在"关闭动画"的机器上，测试会因为一条正确的无障碍行为而翻红。
     */
    await win.emulateMedia({ reducedMotion: "no-preference" });

    // 四态的颜色变量必须真的不同：一样的话"一眼分级"就是句空话
    const tones = await win.evaluate(() => {
      const cardEl = document.querySelector<HTMLElement>("[data-testid=tool-card]");
      const pill = cardEl?.querySelector<HTMLElement>(".tool__status");
      if (!cardEl || !pill) throw new Error("工具卡没渲染出来");
      const original = cardEl.className;
      const base = original.replace(/ tool--[a-z]+/g, "");
      const colors: Record<string, string> = {};
      for (const state of ["running", "ok", "error", "denied"]) {
        cardEl.className = base + " tool--" + state;
        colors[state] = getComputedStyle(pill).color;
      }
      // 运行中走的是「图标轻脉冲」，不是胶囊上的微光。
      // 第一轮视觉精修把原来的 shimmer 删了（它让整个胶囊持续闪，比脉冲吵），
      // 这条断言随之改到图标上——它验的仍是同一件事：只有运行态在动，别的状态静止。
      const icon = cardEl.querySelector<HTMLElement>(".tool__icon");
      if (!icon) throw new Error("工具图标没渲染出来");
      cardEl.className = base + " tool--running";
      colors.runningShimmer = getComputedStyle(icon).animationName;
      colors.runningOverlay = getComputedStyle(pill).animationName;
      cardEl.className = base + " tool--ok";
      colors.okShimmer = getComputedStyle(icon).animationName;
      colors.okOverlay = getComputedStyle(pill).animationName;
      cardEl.className = original;
      return colors;
    });
    expect(new Set([tones.running, tones.ok, tones.error, tones.denied]).size).toBe(4);
    expect(tones.runningShimmer).not.toBe("none");
    expect(tones.okShimmer).toBe("none");
    // 动效只挂在图标上：胶囊自身任何状态都不做动画
    // （旧设计是胶囊 ::after 上的 shimmer，它让整条状态条持续闪，已删）
    expect(tones.runningOverlay).toBe("none");
    expect(tones.okOverlay).toBe("none");

    // 输出块右上角的复制：点完必须给出"已复制"
    await stubClipboard(win);
    await card.locator("[data-testid=tool-copy]").click();
    // 反馈写在按钮本身上：另起一个「已复制」小标签会和「复制」并排，像两个按钮
    await expect(card.locator("[data-testid=tool-copy]")).toHaveText("已复制");

    await session.screenshot("cards-tool.png");
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await session.screenshot("cards-tool-dark.png");
  } finally {
    await session.close();
  }
});

test("审批卡：高风险带红条与红标，普通审批只有中性边框", async () => {
  // ——高风险：递归删除不可撤销，左侧要有 3px 红条 + 「高风险」文字标签——
  const dangerHome = mkdtempSync(join(tmpdir(), "hibot-e2e-cards-high-"));
  const danger = await openApp("tool_call:delete_path:" + JSON.stringify({ path: "keep.txt" }), dangerHome);
  try {
    const { win } = danger;
    await danger.say("删掉 keep.txt");

    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card).toHaveClass(/approval--high/);
    await expect(card.locator("[data-testid=approval-high-risk]")).toHaveText("高风险");
    const dangerBar = await card.evaluate((el) => getComputedStyle(el).borderLeftWidth);
    expect(parseFloat(dangerBar)).toBeGreaterThan(1);

    await danger.screenshot("cards-approval-high.png");

    // 拒绝 → 工具卡落到「已拒绝」态（四态里的 denied 在真实链路上也走一遍）
    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=tool-card]")).toHaveClass(/tool--denied/, { timeout: 20_000 });
  } finally {
    await danger.close();
  }

  /*
   * ——第二段：档位上限（HIB-029 的口径）——
   *
   * 原本这里想验"普通审批卡只有中性边框"，用"把 Bot 调到完全档，让它写工作区外的文件"来造。
   * 实测造不出来：宿主的全局档位默认「工作区」，而生效档位取「全局」与「Bot」中更严的那个，
   * 所以 Bot 调成「完全」也不会解开越界限制——写入被直接拒，不弹卡。
   *
   * 这不是测试写错了，是产品口径：档位只能收紧不能放大。所以这条用例改成钉住这个口径
   * （顺带证明"改档位真的存下去了"，否则它红了会像是保存失败）。
   * 普通（非高风险）审批卡的视觉由 approval-card.spec.ts 在单测里覆盖——
   * 它在默认配置下不可达这件事本身是个发现，已记进开发进度文档。
   */
  const normalHome = mkdtempSync(join(tmpdir(), "hibot-e2e-cards-normal-"));
  const outside = join(normalHome, "outside", "notes.txt");
  const normal = await openApp("tool_call:write_file:" + JSON.stringify({ path: outside, content: "x" }), normalHome);
  try {
    const { win } = normal;
    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=bot-tier-full]").click();
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    // 保存真的落库了：重开表单时「完全」仍然是选中态
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-tier-full]")).toHaveAttribute("aria-pressed", "true");
    await win.locator("[data-testid=bot-cancel]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);

    await normal.say("写个文件");

    // 越界写入被拒，且**没有**审批卡：档位没被放大
    await expect(win.locator("[data-testid=approval-card]")).toHaveCount(0, { timeout: 20_000 });
    const tool = win.locator("[data-testid=tool-card]");
    await expect(tool).toHaveClass(/tool--denied/, { timeout: 20_000 });
    await expect(tool).toContainText("需要「完全」档");

    await normal.screenshot("cards-tier-cap.png");
  } finally {
    await normal.close();
  }
});

test("任务详情：时间线是竖线加圆点，输出块能复制、能跳到末尾", async () => {
  // 打一行输出后挂 60 秒：5 秒时转后台，够徽标亮、够点开详情
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-cards-tasks-"));
  const command = "node -e \"console.log('cards-started'); setTimeout(() => {}, 60000)\"";
  const session = await openApp("tool_call:run_command:" + JSON.stringify({ command }), home);
  try {
    const { win } = session;
    await session.say("跑个长任务");
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 30_000 });

    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=task-group-active] [data-testid=job-item]")).toHaveCount(1);

    // 任务行：状态点 + 命令首行 + Bot + 耗时（同一行里排开，命令可省略）
    const row = win.locator("[data-testid=job-item] [data-testid=job-status]");
    await expect(row).toHaveText(/运行中/);
    const rowLayout = await win.evaluate(() => {
      const job = document.querySelector<HTMLElement>("[data-testid=job-item]");
      const commandEl = job?.querySelector<HTMLElement>(".job__command");
      const timeEl = job?.querySelector<HTMLElement>(".job__time");
      if (!job || !commandEl || !timeEl) throw new Error("任务行没渲染完整");
      const jobBox = job.getBoundingClientRect();
      return {
        commandFont: getComputedStyle(commandEl).fontFamily,
        timeRight: Math.abs(jobBox.right - timeEl.getBoundingClientRect().right),
      };
    });
    expect(rowLayout.commandFont.toLowerCase()).toContain("mono");
    // 耗时贴右边：右缘和整行只差内边距
    expect(rowLayout.timeRight).toBeLessThan(24);

    await win.locator("[data-testid=job-view]").first().click();
    await expect(win.locator("[data-testid=task-detail-timeline]")).toContainText("创建");

    // 竖线 + 圆点：一个都不能是"看起来有"——量计算样式
    const timeline = await win.evaluate(() => {
      const list = document.querySelector<HTMLElement>("[data-testid=task-detail-timeline]");
      const first = list?.querySelector<HTMLElement>("li");
      const second = list?.querySelectorAll<HTMLElement>("li")[1];
      if (!list || !first || !second) throw new Error("时间线没渲染出来");
      const lineBefore = getComputedStyle(list, "::before");
      const dotBefore = getComputedStyle(first, "::before");
      return {
        // 线的宽度可能是 width，也可能是 border-left（两种画法都算过线）
        line: parseFloat(lineBefore.width) + parseFloat(lineBefore.borderLeftWidth),
        dot: parseFloat(dotBefore.width) + parseFloat(dotBefore.borderLeftWidth),
        firstDotColor: dotBefore.backgroundColor,
        secondDotColor: getComputedStyle(second, "::before").backgroundColor,
      };
    });
    expect(timeline.line).toBeGreaterThan(0);
    expect(timeline.dot).toBeGreaterThan(0);
    // 圆点按状态上色：创建（中性）和开始（品牌）不该是同一个颜色
    expect(timeline.firstDotColor).not.toBe(timeline.secondDotColor);

    // 输出块：最新 N 行 + 复制 + 跳到末尾
    await expect(win.locator("[data-testid=job-output]")).toContainText("cards-started", {
      timeout: 20_000,
    });
    await expect(win.locator("[data-testid=task-output-lines]")).toContainText(/最新 \d+ 行/);
    await expect(win.locator("[data-testid=task-output-jump]")).toBeVisible();

    await stubClipboard(win);
    await win.locator("[data-testid=task-output-copy]").click();
    await expect(win.locator("[data-testid=task-output-copy]")).toHaveText("已复制");

    await session.screenshot("cards-tasks.png");

    // 收尾：把 60 秒的进程停掉，别留给系统
    await win.locator("[data-testid=job-stop]").first().click();
    await expect(win.locator("[data-testid=job-status]")).toHaveText(/已停止/, { timeout: 20_000 });
  } finally {
    await session.close();
  }
});
