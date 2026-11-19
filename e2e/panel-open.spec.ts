import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 面板首次打开的耗时验收（M3「可靠」）。
 *
 * 口径与 perf.spec 的"面板切换首帧"一节一致（点击 → 面板节点插进 DOM），
 * 但这里**断预算**，而不是只报数：perf.spec 那一节在 HIBOT_PERF_GATE=1 时
 * 才断言，日常回归里它只是一份报告。
 *
 * 为什么这件事值得一个专门的 spec：首次打开曾经有 300ms 档（35 次里 21 次），
 * 而那 300ms 既不是 chunk 读取也不是渲染，是 React 懒加载那一轮重试没被调度到
 * （取证与改法见 components/lazy-panels.ts 顶部）。这种"什么都没算、就是在等"
 * 的退化，任何断言类的测试都看不出来——它只是慢，功能全对。
 *
 * 三条线：
 * 1. 首次打开 ≤ 100ms（用户点完要在一眨眼内看到真面板）；
 * 2. 重复打开 ≤ 30ms（面板已到货，只剩挂载成本）；
 * 3. 占位 ≤ 50ms 且必须真的出现（2026-11-15 那条 2.1 秒教训的护栏：
 *    "点了没反应"比"慢"更糟，所以占位绝不能为了快被拿掉）。
 */

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    // Windows 上退出后可能还被占用，交给系统清理
  }
}

async function launch(home: string) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=composer]")).toBeVisible({ timeout: 30_000 });
  return { app, win };
}

interface Target {
  /** 打开按钮的 testid */
  open: string;
  /** 面板自己的 testid */
  panel: string;
  /** 遮罩 testid（点它关面板） */
  backdrop: string;
  /** lazy-panels.ts 里的 PanelKey，用来找"模块求值完"那个打点 */
  key: string;
  label: string;
}

const TARGETS: readonly Target[] = [
  { open: "open-settings", panel: "settings-panel", backdrop: "settings-backdrop", key: "settings", label: "设置" },
  { open: "open-jobs", panel: "jobs-panel", backdrop: "jobs-backdrop", key: "tasks", label: "任务" },
  { open: "open-approvals", panel: "approvals-panel", backdrop: "approvals-backdrop", key: "approvals", label: "审批" },
];

interface OpenSample {
  /** 点击 → 占位进 DOM（"我收到点击了"） */
  fallback: number;
  /** 点击 → 面板模块求值完（hibot:panel-loaded:<key>） */
  loaded: number;
  /** 点击 → 真面板进 DOM（被测指标） */
  panel: number;
}

/**
 * 点一次、量三段。
 *
 * 整段放在页面里跑：每次 Playwright 调用都是一次 CDP 往返（几毫秒起），
 * 用它当秒表去量 16ms 级的目标没有意义。MutationObserver 的投递延迟实测 0.1ms
 * （对照实验：自己 append 一个节点，观察者 0.1ms 后就回调），够用。
 */
async function openAndMeasure(win: Page, target: Target): Promise<OpenSample> {
  return await win.evaluate(
    async ({ openId, panelId, key }) => {
      // 上一轮的打点要清掉，否则读到的是上一次的时刻
      for (const entry of performance.getEntriesByType("mark")) {
        if (entry.name.startsWith("hibot:panel-loaded:")) performance.clearMarks(entry.name);
      }
      const button = document.querySelector("[data-testid=" + openId + "]") as HTMLElement | null;
      if (button === null) throw new Error("找不到打开按钮 " + openId);
      const selector = "[data-testid=" + panelId + "]";
      const t0 = performance.now();
      let fallback = -1;
      let panel = -1;
      const observer = new MutationObserver(() => {
        if (fallback < 0 && document.querySelector("[data-testid=panel-loading]") !== null) {
          fallback = performance.now() - t0;
        }
        if (panel < 0 && document.querySelector(selector) !== null) panel = performance.now() - t0;
      });
      observer.observe(document.body, { childList: true, subtree: true });
      button.click();
      // 已经到货的面板是同步挂上的：不进 MutationObserver 也能立刻看到
      if (document.querySelector(selector) !== null) panel = performance.now() - t0;
      const loadedMark = (): number => {
        const entry = performance.getEntriesByName("hibot:panel-loaded:" + key, "mark")[0];
        return entry === undefined ? -1 : entry.startTime - t0;
      };
      const started = performance.now();
      await new Promise<void>((resolve) => {
        const tick = (): void => {
          if (panel >= 0 || performance.now() - started > 10_000) {
            resolve();
            return;
          }
          setTimeout(tick, 1);
        };
        tick();
      });
      observer.disconnect();
      /*
       * 保留一位小数就够了：这些数字是给人看的毫秒值，多两位只会让日志更难扫。
       *
       * 取整写成内联表达式而不是一个小函数：这段代码是**在页面里跑的**
       * （evaluate 的函数体被序列化后注入渲染进程），模块作用域里的东西一概不可见——
       * 调外部函数会直接 ReferenceError（踩过）；而在里面定义又会撞
       * unicorn/consistent-function-scoping（它不捕获任何外部变量）。
       */
      return {
        fallback: Math.round(fallback * 10) / 10,
        loaded: Math.round(loadedMark() * 10) / 10,
        panel: Math.round(panel * 10) / 10,
      };
    },
    { openId: target.open, panelId: target.panel, key: target.key },
  );
}

/** 关面板：直接点遮罩，绕开 Playwright 的"可操作性等待"（headless 只有几 fps） */
async function closePanel(win: Page, target: Target): Promise<void> {
  await win.evaluate(
    async ({ backdrop, panel }) => {
      const element = document.querySelector("[data-testid=" + backdrop + "]");
      if (element === null) return;
      const selector = "[data-testid=" + panel + "]";
      await new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (document.querySelector(selector) !== null) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        (element as HTMLElement).click();
        setTimeout(() => {
          observer.disconnect();
          resolve();
        }, 5_000);
      });
    },
    { backdrop: target.backdrop, panel: target.panel },
  );
  expect(await win.evaluate((panel) => document.querySelector("[data-testid=" + panel + "]") === null, target.panel)).toBe(true);
}

test("面板首次打开 ≤100ms、重复打开 ≤30ms，占位仍在同一帧出现", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-panel-open-"));
  const { app, win } = await launch(home);
  try {
    for (const target of TARGETS) {
      const first = await openAndMeasure(win, target);
      const repeats: OpenSample[] = [];
      for (let index = 0; index < 4; index += 1) {
        await closePanel(win, target);
        repeats.push(await openAndMeasure(win, target));
      }
      await closePanel(win, target);
      const worstRepeat = Math.max(...repeats.map((sample) => sample.panel));
      console.log(
        "[panel-open] " + target.label +
          "：占位 " + first.fallback + "ms｜模块" + first.loaded + "ms｜真面板 " + first.panel + "ms；" +
          "重复 " + JSON.stringify(repeats.map((sample) => sample.panel)),
      );

      // 预算：首次打开 ≤100ms。改前这一格在 6 个 Electron 并行时是 305-310ms
      expect(first.panel, target.label + " 首次打开").toBeLessThanOrEqual(100);
      // 占位必须真的出现，而且要在 50ms 内——这是"点了有反应"的全部凭据
      expect(first.fallback, target.label + " 占位出现的时刻").toBeGreaterThan(0);
      expect(first.fallback, target.label + " 占位出现的时刻").toBeLessThanOrEqual(50);
      // 已到货的面板只该剩挂载成本：不能比改前（1.2-5.5ms）退化
      expect(worstRepeat, target.label + " 重复打开最坏值").toBeLessThanOrEqual(30);
    }
  } finally {
    await app.close().catch(() => undefined);
    cleanup(home);
  }
});

/**
 * 冷开的那一轮单独再验一次。
 *
 * reload 会清掉渲染器的模块表：面板 chunk 必须重新取一次，这正是改前落到
 * 300-310ms 的那种状态（六个 Electron 并行时六个 worker 几乎一模一样）。
 * 不把这一条并进上面的循环，是因为它验的东西不同：上面是"进程内各种首开"，
 * 这条是"chunk 完全没在内存里"。
 */
test("刷新之后（chunk 不在内存里）首次打开依然 ≤100ms", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-panel-cold-"));
  const { app, win } = await launch(home);
  try {
    await win.evaluate(() => location.reload());
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 30_000 });

    const target = TARGETS[0]!;
    const sample = await openAndMeasure(win, target);
    console.log(
      "[panel-open] 冷开（reload 后）" + target.label + "：占位 " + sample.fallback +
        "ms｜模块 " + sample.loaded + "ms｜真面板 " + sample.panel + "ms",
    );

    expect(sample.fallback, "冷开时占位出现的时刻").toBeGreaterThan(0);
    expect(sample.fallback, "冷开时占位出现的时刻").toBeLessThanOrEqual(50);
    expect(sample.loaded, "冷开时模块求值完的时刻").toBeGreaterThan(0);
    expect(sample.panel, "冷开时真面板出现的时刻").toBeLessThanOrEqual(100);
  } finally {
    await app.close().catch(() => undefined);
    cleanup(home);
  }
});
