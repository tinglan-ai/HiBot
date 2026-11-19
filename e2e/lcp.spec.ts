import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 首屏 LCP 专项（HIB-141 的收口，卡片「LCP 攻坚」）。
 *
 * 为什么单独一个 spec：《07-性能实测报告》§12.4 把 941.9ms 拆成三段，
 * 只有「可交互 → 窗口可见」（114ms）和「窗口显示 → LCP」（165ms）是我们能改的，
 * 而 perf.spec.ts 一趟要跑冷启动 + 内存 + 面板 + 数据库（好几分钟），
 * 改一次窗口显示时机就要等一轮，量不动。这里只做一件事：真窗口冷启动，报 LCP。
 *
 * 口径（**与 perf.spec.ts 完全一致，不许放松**）：
 * - 起算点是「主进程被创建」（process.uptime 反推），不是 electron.launch()；
 * - LCP 取 largest-contentful-paint 的 buffered 条目，**在页面加载完之后挂 observer**，
 *   与 perf.spec 的取值点相同（早期用 addInitScript 挂钩会让数字变早，那就是换口径）；
 * - 真窗口（HIBOT_PERF_WINDOW=1），headless 下没有帧，量不到 LCP。
 *
 * 额外多记两样 perf.spec 没有的：LCP 元素是谁（tagName/class/size）与
 * 「可交互 → 窗口可见」「窗口可见 → LCP」这两段——改窗口显示时机时必须能看出
 * 是这一段变快了，还是把「可交互」拖慢了。
 */

const OUT_DIR = join(process.cwd(), ".tmp", "perf");
const REAL_WINDOW = process.env.HIBOT_PERF_WINDOW === "1";

/** 预算来自《20-前端/02-性能预算与验收》§1.1 #5 */
const LCP_BUDGET_MS = 800;

function saveResult(name: string, data: unknown): void {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, name + ".json"), JSON.stringify(data, null, 2), "utf8");
}

function median(values: number[]): number {
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    // Windows 上退出后句柄可能还占着，交给系统清理（与 perf.spec 同款）
  }
}

interface VisibleAt {
  ms: number | null;
  imprecise: boolean;
}

/**
 * 窗口可见时刻 = 主进程 isVisible() 变 true。
 *
 * 必须尽早挂：firstWindow() 一返回就挂，否则 show() 已经发生，量到的只是
 * "我来看的时候它已经可见了"。headless 下窗口从不 show，这里会一直等到 deadline。
 */
async function measureVisible(app: ElectronApplication): Promise<VisibleAt> {
  if (!REAL_WINDOW) return { ms: null, imprecise: false };
  return await app.evaluate(async ({ BrowserWindow: BW }) => {
    const started = Date.now() - Math.round(process.uptime() * 1000);
    const first = BW.getAllWindows()[0];
    const alreadyVisible = first !== undefined && first.isVisible();
    return await new Promise<{ ms: number | null; imprecise: boolean }>((resolve) => {
      const deadline = Date.now() + 10_000;
      const check = (): void => {
        const win = BW.getAllWindows()[0];
        if (win !== undefined && win.isVisible()) {
          resolve({ ms: Date.now() - started, imprecise: alreadyVisible });
          return;
        }
        if (Date.now() > deadline) {
          resolve({ ms: null, imprecise: false });
          return;
        }
        setTimeout(check, 1);
      };
      check();
    });
  });
}

interface BootStages {
  /** boot:enter 的绝对时刻（Date.now 口径，用来和 procStart 相减） */
  enterAt: number | null;
  /** 各阶段相对 boot:enter 的毫秒数 */
  relative: Record<string, number>;
}

/** 主进程启动日志里的阶段（相对 boot:enter） */
function readBootStages(home: string): BootStages {
  const dir = join(home, "logs");
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => name.startsWith("startup-")).toSorted();
  } catch {
    return { enterAt: null, relative: {} };
  }
  if (files.length === 0) return { enterAt: null, relative: {} };
  const stages: Array<{ stage: string; at: number }> = [];
  for (const line of readFileSync(join(dir, files[files.length - 1]!), "utf8").split("\n")) {
    const match = /^\[(.+?)] boot:([A-Za-z]+) /.exec(line);
    if (match === null) continue;
    const at = Date.parse(match[1]!);
    if (Number.isNaN(at)) continue;
    stages.push({ stage: match[2]!, at });
  }
  const enter = stages.find((entry) => entry.stage === "enter")?.at;
  const relative: Record<string, number> = {};
  for (const entry of stages) if (enter !== undefined) relative[entry.stage] = entry.at - enter;
  return { enterAt: enter ?? null, relative };
}

/** 一段 LCP 观测结果：既要有时间，也要说明"最大的一块是谁" */
interface LcpSample {
  startTime: number;
  /**
   * 元素身份。加骨架的初衷是让 LCP 落在骨架上，但实测首帧就带着真界面
   * （见下方 lcpIsSkeleton），所以这里多数时候报出来的是真界面的那段提示文字。
   */
  tagName: string;
  className: string;
  id: string;
  /** 候选面积（CSS px²）：用于判断"骨架那块够不够大" */
  size: number;
  /** 观测到几条候选（多的会被 250ms 内的更新换掉） */
  candidates: Array<{ startTime: number; tagName: string; className: string; size: number }>;
}

interface BootSample {
  run: number;
  /**
   * 窗口 show() 真的执行时刻（主进程 boot:shown 打点）。
   * 为什么不用 isVisible() 轮询：窗口"建完就显示"之后，测量脚本拿到句柄时它早就可见了，
   * 轮询到的只能是个上界（procToVisibleMs 的 note 里写明）。要判断"显示有没有被拖慢"，
   * 只能用这个打点。
   */
  procToShownMs: number | null;
  /** domcontentloaded 那一刻骨架还在不在（DCL 等 defer 模块执行完，所以 false 只说明"已经摘了"） */
  skeletonAtDcl: boolean;
  /** LCP 元素是不是骨架：只有骨架真赢下首帧才会是 true（本机 12 次实测全是 false） */
  lcpIsSkeleton: boolean;
  /** 可交互那一刻骨架是否已经摘掉：摘晚了它会一直盖着界面 */
  skeletonGoneAtInteractive: boolean;
  procToVisibleMs: number | null;
  procToInteractiveMs: number | null;
  procToFcpMs: number | null;
  procToLcpMs: number | null;
  /** 可交互 → 窗口可见：窗口显示时机那一项就是冲它去的 */
  interactiveToVisibleMs: number | null;
  /** 窗口可见 → LCP：首帧渲染量那一项 */
  visibleToLcpMs: number | null;
  lcp: LcpSample | null;
  marks: Record<string, number>;
  /** 主进程启动日志各阶段（相对 boot:enter） */
  logStages: Record<string, number>;
}

async function bootOnce(run: number): Promise<BootSample> {
  const home = mkdtempSync(join(tmpdir(), "hibot-lcp-" + String(run) + "-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 真窗口模式下把"点 × 收进托盘"关掉，否则 app.close() 会被托盘拦成 hide，测试挂死
  writeFileSync(
    join(home, "ui.json"),
    JSON.stringify({ closeToTray: false, rememberWindow: false, launchAtLogin: false }),
    "utf8",
  );
  const headlessEnv = REAL_WINDOW ? {} : { HIBOT_HEADLESS: "1" };
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, ...headlessEnv, HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    const visibleAt = measureVisible(app);
    await win.waitForLoadState("domcontentloaded");
    const skeletonAtDcl = await win.evaluate(() => document.getElementById("boot-skeleton") !== null);
    const procStart = await app.evaluate(() => Date.now() - Math.round(process.uptime() * 1000));
    // 可交互的产品真值：输入框在、看得见（与 perf.spec 同一个判据）
    await win.locator("[data-testid=composer]").waitFor({ state: "visible", timeout: 30_000 });
    // 骨架必须在真界面可交互时已经退场，否则它会一直盖着界面（pointer-events 已兜底，但那是兜底不是设计）
    const skeletonGoneAtInteractive = await win.evaluate(() => document.getElementById("boot-skeleton") === null);

    const renderer = await win.evaluate(() => {
      const marks: Record<string, number> = {};
      for (const entry of performance.getEntriesByType("mark")) marks[entry.name] = entry.startTime;
      const paints: Record<string, number> = {};
      for (const entry of performance.getEntriesByType("paint")) paints[entry.name] = entry.startTime;
      return { timeOrigin: performance.timeOrigin, marks, paints };
    });

    // LCP：buffered 观测 + 300ms 缓冲，与 perf.spec.ts 的取值窗口一致
    const lcp = await win.evaluate(
      () =>
        new Promise<LcpSample | null>((resolve) => {
          const candidates: LcpSample["candidates"] = [];
          let value: LcpSample | null = null;
          try {
            const observer = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                const paint = entry as PerformanceEntry & { element?: Element | null; size?: number };
                const element = paint.element ?? null;
                const item = {
                  startTime: entry.startTime,
                  tagName: element === null ? "" : element.tagName,
                  className: element === null ? "" : (element.getAttribute("class") ?? ""),
                  size: paint.size ?? 0,
                };
                candidates.push(item);
                value = { ...item, id: element === null ? "" : element.id, candidates: [] };
              }
            });
            observer.observe({ type: "largest-contentful-paint", buffered: true });
            setTimeout(() => {
              observer.disconnect();
              if (value !== null) value.candidates = candidates;
              resolve(value);
            }, 300);
          } catch {
            resolve(null);
          }
        }),
    );

    const visible = await visibleAt;
    const stages = readBootStages(home);
    const logStages = stages.relative;
    const at = (name: string): number | null => {
      const value = renderer.marks[name];
      return value === undefined ? null : renderer.timeOrigin + value - procStart;
    };
    const fcp = renderer.paints["first-contentful-paint"] ?? renderer.paints["first-paint"];
    const sample: BootSample = {
      run,
      procToShownMs:
        stages.enterAt === null || logStages["shown"] === undefined
          ? null
          : stages.enterAt + logStages["shown"]! - procStart,
      skeletonAtDcl,
      lcpIsSkeleton: lcp !== null && lcp.className.includes("boot-skeleton"),
      skeletonGoneAtInteractive,
      procToVisibleMs: visible.ms,
      procToInteractiveMs: at("hibot:first-interactive"),
      procToFcpMs: fcp === undefined ? null : renderer.timeOrigin + fcp - procStart,
      procToLcpMs: lcp === null ? null : renderer.timeOrigin + lcp.startTime - procStart,
      interactiveToVisibleMs:
        visible.ms === null || at("hibot:first-interactive") === null
          ? null
          : visible.ms - at("hibot:first-interactive")!,
      visibleToLcpMs:
        visible.ms === null || lcp === null || at("hibot:first-interactive") === null
          ? null
          : renderer.timeOrigin + lcp.startTime - procStart - visible.ms,
      lcp,
      marks: renderer.marks,
      logStages,
    };
    saveResult((REAL_WINDOW ? "lcp-run-" : "lcp-headless-run-") + String(run), sample);
    return sample;
  } finally {
    await app.close().catch(() => undefined);
    cleanup(home);
  }
}

/** 每轮的结果都打出来：改窗口显示时机时，只有逐轮看得见才知道中位数是被谁拖动的 */
function report(label: string, samples: BootSample[]): void {
  console.log("[" + label + "] 每轮：");
  for (const sample of samples) {
    const lcp = sample.lcp;
    console.log(
      "  #" + String(sample.run) +
        " show " + String(sample.procToShownMs === null ? "?" : round1(sample.procToShownMs)) +
        " 可见 " + String(sample.procToVisibleMs === null ? "?" : round1(sample.procToVisibleMs)) +
        " 可交互 " + String(sample.procToInteractiveMs) +
        " FCP " + String(sample.procToFcpMs) +
        " LCP " + String(sample.procToLcpMs) +
        "（骨架@DCL " + String(sample.skeletonAtDcl) + "；元素 " +
          (lcp === null ? "无" : lcp.tagName + "." + lcp.className + " " + String(lcp.size) + "px²") +
        "；可交互→可见 " + String(sample.interactiveToVisibleMs) +
        "，可见→LCP " + String(sample.visibleToLcpMs) + "）",
    );
  }
}

test((REAL_WINDOW ? "真窗口" : "headless") + "首屏 LCP：3 次冷启动", async () => {
  test.setTimeout(300_000);
  const samples: BootSample[] = [];
  for (let run = 1; run <= 3; run += 1) samples.push(await bootOnce(run));

  const lcp = samples.map((s) => s.procToLcpMs).filter((v): v is number => v !== null);
  const visible = samples.map((s) => s.procToVisibleMs).filter((v): v is number => v !== null);
  const shown = samples.map((s) => s.procToShownMs).filter((v): v is number => v !== null);
  const interactive = samples.map((s) => s.procToInteractiveMs).filter((v): v is number => v !== null);
  const fcp = samples.map((s) => s.procToFcpMs).filter((v): v is number => v !== null);
  const interactiveToVisible = samples.map((s) => s.interactiveToVisibleMs).filter((v): v is number => v !== null);
  const visibleToLcp = samples.map((s) => s.visibleToLcpMs).filter((v): v is number => v !== null);
  const summary = {
    realWindow: REAL_WINDOW,
    at: new Date().toISOString(),
    runs: samples,
    procToLcpMs: { values: lcp.map(round1), median: lcp.length === 0 ? null : round1(median(lcp)) },
    procToShownMs: { values: shown.map(round1), median: shown.length === 0 ? null : round1(median(shown)) },
    procToVisibleMs: {
      values: visible.map(round1),
      median: visible.length === 0 ? null : round1(median(visible)),
      note: "isVisible() 轮询：窗口现在就绪即显示，量到的只是上界；精确值看 procToShownMs",
    },
    procToInteractiveMs: { values: interactive.map(round1), median: round1(median(interactive)) },
    procToFcpMs: { values: fcp.map(round1), median: fcp.length === 0 ? null : round1(median(fcp)) },
    interactiveToVisibleMs: { values: interactiveToVisible.map(round1), median: interactiveToVisible.length === 0 ? null : round1(median(interactiveToVisible)) },
    visibleToLcpMs: { values: visibleToLcp.map(round1), median: visibleToLcp.length === 0 ? null : round1(median(visibleToLcp)) },
    budgetMs: LCP_BUDGET_MS,
    withinBudget: lcp.length > 0 && Math.max(...lcp) <= LCP_BUDGET_MS,
  };
  saveResult(REAL_WINDOW ? "lcp-window" : "lcp-headless", summary);
  report("perf/lcp", samples);
  expect(samples.every((sample) => sample.skeletonGoneAtInteractive), "到可交互时首屏骨架还留在 DOM 里").toBe(true);
  console.log(
    "[perf/lcp] 中位：窗口 show " + String(summary.procToShownMs.median) +
      "ms／窗口可见(isVisible 上界) " + String(summary.procToVisibleMs.median) +
      "ms／可交互 " + String(summary.procToInteractiveMs.median) +
      "ms／FCP " + String(summary.procToFcpMs.median) +
      "ms／LCP " + String(summary.procToLcpMs.median) +
      "ms（预算 " + String(LCP_BUDGET_MS) + "ms，最大 " + String(lcp.length === 0 ? null : round1(Math.max(...lcp))) + "ms）",
  );
  /**
   * 这里**不做预算断言**，也不把断言搬进 perf.spec.ts：三次复测都没进线
   * （最乐观的一次 881ms），门禁只会 100% 红。这个 spec 的职责是把数报出来，
   * 让下一次改窗口显示时机/首帧内容量的人立刻看到三段各自动没动——
   * 为什么断言仍然不加、以及差距卡在哪，写在 perf.spec.ts 冷启动那一节的长注释里。
   */
});
