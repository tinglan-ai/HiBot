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

/**
 * 诊断用 trace（HIBOT_LCP_TRACE=1 才开）。
 *
 * 为什么要做成开关而不是默认：tracing 自己有开销（几十毫秒级的主线程采样），
 * **带 trace 的样本不能和无 trace 的批混着算中位数**——那会把"改了什么"和
 * "这次开没开 trace"混成同一个变量。默认关，要归因那 269ms 时单独开一批。
 *
 * 对齐方式刻意选了最简单的：不依赖 trace 的绝对时钟（它和 performance.now 不是
 * 同一个基准，之前试图反推一直差个几十分钟），而是拿 trace 里的
 * firstContentfulPaint 当 0 点，所有事件报"首绘前 −Nms"。够回答
 * "DOM 就位到画出来这段时间主线程在干什么"，又不会有对齐误差。
 */
const TRACE_ENABLED = process.env.HIBOT_LCP_TRACE === "1";

interface RawTraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  cat?: string;
  args?: Record<string, unknown>;
}

interface TraceSummary {
  /** 以首次内容绘制为 0 点：负数 = 首绘之前 */
  zero: "first-contentful-paint";
  /** 渲染器主线程上 ≥2ms 的任务 */
  mainTasks: Array<{ at: number; ms: number; name: string }>;
  /** 帧/合成侧的关键时刻 */
  frames: Array<{ at: number; name: string }>;
}

/**
 * 把 trace 压成"首绘前发生了什么"。
 *
 * 只留两类东西：主线程上 ≥2ms 的任务（长任务、强制布局、文本塑形都在这），
 * 和合成侧的首绘/提交/上屏时刻（判断"渲染器画完了但没上屏"）。
 * 原始 trace 动辄几十 MB，存下来没人看，也不该进仓库。
 */
function summarizeTrace(events: RawTraceEvent[]): TraceSummary | null {
  const fcp = events.find((event) => event.name === "firstContentfulPaint");
  if (fcp === undefined) return null;
  const at = (ts: number): number => Math.round((ts - fcp.ts) / 1000);
  const main = events.find((event) => event.name === "thread_name" && (event.args as { name?: string } | undefined)?.name === "CrRendererMain");
  const mainTasks =
    main === undefined
      ? []
      : events
          .filter((event) => event.pid === main.pid && event.tid === main.tid && event.ph === "X" && (event.dur ?? 0) >= 2000)
          .filter((event) => at(event.ts) >= -700 && at(event.ts) <= 50)
          .map((event) => ({ at: at(event.ts), ms: Math.round((event.dur ?? 0) / 100) / 10, name: event.name }))
          .toSorted((left, right) => left.at - right.at);
  const frameNames = new Set(["firstPaint", "firstContentfulPaint", "Display::DrawAndSwap", "Commit", "CompositeLayers", "BeginMainFrame"]);
  const frames = events
    .filter((event) => frameNames.has(event.name))
    .map((event) => ({ at: at(event.ts), name: event.name }))
    .filter((event) => event.at >= -700 && event.at <= 100)
    .toSorted((left, right) => left.at - right.at)
    .slice(0, 80);
  return { zero: "first-contentful-paint", mainTasks, frames };
}

/** 开一段 trace；返回 collector，落数据时调它。失败一律返回 null——诊断不许把测量搞挂 */
async function startTrace(app: ElectronApplication): Promise<{ stop: () => Promise<TraceSummary | null> } | null> {
  try {
    const browser = app.context().browser();
    const session =
      browser === null
        ? await app.context().newCDPSession(await app.firstWindow())
        : await browser.newBrowserCDPSession();
    const events: RawTraceEvent[] = [];
    session.on("Tracing.dataCollected" as never, (payload: unknown) => {
      const value = (payload as { value?: RawTraceEvent[] }).value;
      if (Array.isArray(value)) events.push(...value);
    });
    const done = new Promise<void>((resolve) => session.on("Tracing.tracingComplete" as never, () => resolve()));
    await session.send("Tracing.start" as never, {
      categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "blink.user_timing", "toplevel", "blink", "cc", "viz"].join(","),
      // ReportEvents：边采边回传，避免 Tracing.end 一次性吐一个几十 MB 的字符串
      transferMode: "ReportEvents",
    } as never);
    return {
      stop: async () => {
        try {
          await session.send("Tracing.end" as never, {});
          await done;
          return summarizeTrace(events);
        } catch {
          return null;
        }
      },
    };
  } catch {
    return null;
  }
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
  /**
   * 进程创建 → 文档创建（渲染器 timeOrigin）。
   *
   * 这一格是《07》§14 里"另一段地板"的直接读数：它之前是 Electron 二进制 + 主进程 bundle +
   * 宿主启动 + new BrowserWindow，之后才是"文档建出来到首帧上屏"。两段各自定预算时都用得上，
   * 也是判断"这一轮改的是启动还是首帧"的唯一分界。
   */
  procToDocMs: number | null;
  procToInteractiveMs: number | null;
  procToFcpMs: number | null;
  procToLcpMs: number | null;
  /** 可交互 → 窗口可见：窗口显示时机那一项就是冲它去的 */
  interactiveToVisibleMs: number | null;
  /** 窗口可见 → LCP：首帧渲染量那一项 */
  visibleToLcpMs: number | null;
  /**
   * 可交互 → 首次内容绘制。**这是本轮要拆的那一段**：
   * §13 里它和「可见 → LCP」混在同一个数里，看不出到底是"没画"还是"画了没上屏"。
   */
  interactiveToFcpMs: number | null;
  /** 首次内容绘制 → LCP 候选：> 0 说明最大的一块是"后画的"，不是首帧 */
  fcpToLcpMs: number | null;
  /** 主线程上的长任务（buffered，挂得晚也能拿到历史；headless 下常为空） */
  longTasks: Array<{ at: number; ms: number }>;
  /** 长动画帧（LoAF）：比长任务更能说明"这一帧为什么花了这么久" */
  loaf: Array<{ at: number; ms: number; blockMs: number }>;
  /** HIBOT_LCP_TRACE=1 时的 trace 摘要，平时是 null */
  trace: TraceSummary | null;
  lcp: LcpSample | null;
  marks: Record<string, number>;
  /**
   * 首帧后收尾（托盘 / hibot:// 注册 / 开机自启状态）真的开始的那一刻。
   * 《07》§16 的验收就是它必须**晚于 FCP**：早于 FCP 说明这批活没被推出去。
   */
  procToDeferStartMs: number | null;
  /** 收尾结束时刻：与上面一格相减 = 这批工作自己花了多少 */
  procToDeferDoneMs: number | null;
  /**
   * 宿主就绪时刻（boot:host 打点）。
   *
   * 《07》§18 量出来：启动段里除 Electron 自己之外的第二个大头就是它——渲染器要等这个
   * 才能拿到 origin/token 发第一个请求。想"把窗口提到宿主前面"时，这一格是收益的上限。
   */
  procToHostReadyMs: number | null;
  /**
   * app ready → 宿主就绪的间隔。
   *
   * 今天是 startHost() 自身的耗时（47ms 上下，几乎全是开库 + 14 个迁移那一段同步代码）。
   * **顺序一改这个数就不再等于 startHost**：窗口挪到宿主之前时，它包含开窗那几十毫秒。
   */
  readyToHostMs: number | null;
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
    // trace 必须尽早开：要覆盖的正是"文档创建之后"这一段
    const trace = TRACE_ENABLED ? await startTrace(app) : null;
    const visibleAt = measureVisible(app);
    await win.waitForLoadState("domcontentloaded");
    const skeletonAtDcl = await win.evaluate(() => document.getElementById("boot-skeleton") !== null);
    const procStart = await app.evaluate(() => Date.now() - Math.round(process.uptime() * 1000));
    // 可交互的产品真值：输入框在、看得见（与 perf.spec 同一个判据）
    await win.locator("[data-testid=composer]").waitFor({ state: "visible", timeout: 30_000 });
    // 骨架必须在真界面可交互时已经退场，否则它会一直盖着界面（pointer-events 已兜底，但那是兜底不是设计）
    const skeletonGoneAtInteractive = await win.evaluate(() => document.getElementById("boot-skeleton") === null);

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

    /**
     * marks/paints **必须在 LCP 落定之后再读**。
     *
     * 这里原来是在 waitFor(composer) 之后读的，于是 FCP 恒为 null：首次内容绘制
     * 发生在输入框进 DOM 之后约 250ms（本文这一段），读早了它还不存在。
     * 那时候报出来的 "FCP null" 是读取时机的问题，不是"没有首绘"。
     */
    const renderer = await win.evaluate(() => {
      const marks: Record<string, number> = {};
      for (const entry of performance.getEntriesByType("mark")) marks[entry.name] = entry.startTime;
      const paints: Record<string, number> = {};
      for (const entry of performance.getEntriesByType("paint")) paints[entry.name] = entry.startTime;
      return { timeOrigin: performance.timeOrigin, marks, paints };
    });

    /**
     * 长任务 / LoAF 用 buffered 观测**事后**取：挂得晚也能拿到历史，不会因为
     * "观测器装得比事件晚"而漏掉最关键的那几帧（这正是 FCP 那次踩的坑）。
     * 拿不到（headless 不产帧、或版本不支持）就是空数组，不编数。
     */
    const diagnostics = await win.evaluate(
      () =>
        new Promise<{ longTasks: Array<{ at: number; ms: number }>; loaf: Array<{ at: number; ms: number; blockMs: number }> }>((resolve) => {
          const longTasks: Array<{ at: number; ms: number }> = [];
          const loaf: Array<{ at: number; ms: number; blockMs: number }> = [];
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) longTasks.push({ at: Math.round(entry.startTime), ms: Math.round(entry.duration) });
            }).observe({ type: "longtask", buffered: true });
          } catch {
            // 不支持就空着：报告里写"没测到"，而不是假装 0 个
          }
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                const frame = entry as PerformanceEntry & { blockingDuration?: number };
                loaf.push({ at: Math.round(entry.startTime), ms: Math.round(entry.duration), blockMs: Math.round(frame.blockingDuration ?? 0) });
              }
            }).observe({ type: "long-animation-frame", buffered: true });
          } catch {
            // 同上
          }
          setTimeout(() => resolve({ longTasks, loaf }), 200);
        }),
    );

    const traceSummary = trace === null ? null : await trace.stop();
    const visible = await visibleAt;
    const stages = readBootStages(home);
    const logStages = stages.relative;
    const at = (name: string): number | null => {
      const value = renderer.marks[name];
      return value === undefined ? null : renderer.timeOrigin + value - procStart;
    };
    const fcp = renderer.paints["first-contentful-paint"] ?? renderer.paints["first-paint"];
    /** 把某个 boot: 阶段换算到「相对进程创建」这个轴上（和 FCP/LCP 同一个零点） */
    const stageAt = (name: string): number | null =>
      stages.enterAt === null || logStages[name] === undefined ? null : round1(stages.enterAt + logStages[name]! - procStart);
    const sample: BootSample = {
      run,
      procToShownMs: stageAt("shown"),
      procToDeferStartMs: stageAt("defer"),
      procToDeferDoneMs: stageAt("deferDone"),
      procToHostReadyMs: stageAt("host"),
      readyToHostMs:
        logStages.host === undefined || logStages.ready === undefined
          ? null
          : round1(logStages.host - logStages.ready),
      skeletonAtDcl,
      lcpIsSkeleton: lcp !== null && lcp.className.includes("boot-skeleton"),
      skeletonGoneAtInteractive,
      procToVisibleMs: visible.ms,
      procToDocMs: round1(renderer.timeOrigin - procStart),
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
      interactiveToFcpMs:
        fcp === undefined || at("hibot:first-interactive") === null
          ? null
          : round1(renderer.timeOrigin + fcp - procStart - at("hibot:first-interactive")!),
      fcpToLcpMs: fcp === undefined || lcp === null ? null : round1(lcp.startTime - fcp),
      longTasks: diagnostics.longTasks.map((task) => ({ at: round1(renderer.timeOrigin + task.at - procStart), ms: task.ms })),
      loaf: diagnostics.loaf.map((frame) => ({ at: round1(renderer.timeOrigin + frame.at - procStart), ms: frame.ms, blockMs: frame.blockMs })),
      trace: traceSummary,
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
        " 文档 " + String(sample.procToDocMs === null ? "?" : round1(sample.procToDocMs)) +
        " 可见 " + String(sample.procToVisibleMs === null ? "?" : round1(sample.procToVisibleMs)) +
        " 可交互 " + String(sample.procToInteractiveMs) +
        " FCP " + String(sample.procToFcpMs) +
        " LCP " + String(sample.procToLcpMs) +
        " 宿主就绪 " + String(sample.procToHostReadyMs) + "（ready→host " + String(sample.readyToHostMs) + "）" +
        " 首帧后收尾 " + String(sample.procToDeferStartMs) + "–" + String(sample.procToDeferDoneMs) +
        "（骨架@DCL " + String(sample.skeletonAtDcl) + "；元素 " +
          (lcp === null ? "无" : lcp.tagName + "." + lcp.className + " " + String(lcp.size) + "px²") +
        "；可交互→可见 " + String(sample.interactiveToVisibleMs) +
        "，可见→LCP " + String(sample.visibleToLcpMs) +
        "，可交互→FCP " + String(sample.interactiveToFcpMs) +
        "，FCP→LCP " + String(sample.fcpToLcpMs) +
        "，文档→FCP " +
          String(
            sample.procToDocMs === null || sample.procToFcpMs === null
              ? "?"
              : round1(sample.procToFcpMs - sample.procToDocMs),
          ) +
        "）",
    );
    // 长任务 / LoAF 只在有东西可报时才单独打一行：headless 下它们一般都是空的
    if (sample.longTasks.length > 0 || sample.loaf.length > 0) {
      console.log("      长任务 " + JSON.stringify(sample.longTasks) + "  LoAF " + JSON.stringify(sample.loaf));
    }
    if (sample.trace !== null) {
      console.log("      trace 主线程≥2ms 任务（相对首次内容绘制）" + JSON.stringify(sample.trace.mainTasks.slice(0, 8)));
    }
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
  const doc = samples.map((s) => s.procToDocMs).filter((v): v is number => v !== null);
  const docToFcp = samples
    .map((s) => (s.procToDocMs === null || s.procToFcpMs === null ? null : round1(s.procToFcpMs - s.procToDocMs)))
    .filter((v): v is number => v !== null);
  const deferStart = samples.map((s) => s.procToDeferStartMs).filter((v): v is number => v !== null);
  const deferDone = samples.map((s) => s.procToDeferDoneMs).filter((v): v is number => v !== null);
  const hostReady = samples.map((s) => s.procToHostReadyMs).filter((v): v is number => v !== null);
  const readyToHost = samples.map((s) => s.readyToHostMs).filter((v): v is number => v !== null);
  const interactiveToVisible = samples.map((s) => s.interactiveToVisibleMs).filter((v): v is number => v !== null);
  const visibleToLcp = samples.map((s) => s.visibleToLcpMs).filter((v): v is number => v !== null);
  const interactiveToFcp = samples.map((s) => s.interactiveToFcpMs).filter((v): v is number => v !== null);
  const fcpToLcp = samples.map((s) => s.fcpToLcpMs).filter((v): v is number => v !== null);
  const summary = {
    realWindow: REAL_WINDOW,
    /** 带 trace 的批不能和无 trace 的批比中位数，落盘时要看得出来 */
    traceEnabled: TRACE_ENABLED,
    at: new Date().toISOString(),
    runs: samples,
    interactiveToFcpMs: {
      values: interactiveToFcp.map(round1),
      median: interactiveToFcp.length === 0 ? null : round1(median(interactiveToFcp)),
      note: "可交互 → 首次内容绘制：本轮要拆的那一段（§14）",
    },
    fcpToLcpMs: { values: fcpToLcp.map(round1), median: fcpToLcp.length === 0 ? null : round1(median(fcpToLcp)) },
    procToLcpMs: { values: lcp.map(round1), median: lcp.length === 0 ? null : round1(median(lcp)) },
    procToShownMs: { values: shown.map(round1), median: shown.length === 0 ? null : round1(median(shown)) },
    procToVisibleMs: {
      values: visible.map(round1),
      median: visible.length === 0 ? null : round1(median(visible)),
      note: "isVisible() 轮询：窗口现在就绪即显示，量到的只是上界；精确值看 procToShownMs",
    },
    procToInteractiveMs: { values: interactive.map(round1), median: round1(median(interactive)) },
    procToFcpMs: { values: fcp.map(round1), median: fcp.length === 0 ? null : round1(median(fcp)) },
    procToDocMs: { values: doc.map(round1), median: doc.length === 0 ? null : round1(median(doc)) },
    procToHostReadyMs: {
      values: hostReady.map(round1),
      median: hostReady.length === 0 ? null : round1(median(hostReady)),
      note: "宿主就绪（boot:host）：渲染器拿到 origin/token 之前必须等它；「窗口提到宿主前面」的收益上限就是它与文档的先后",
    },
    readyToHostMs: {
      values: readyToHost.map(round1),
      median: readyToHost.length === 0 ? null : round1(median(readyToHost)),
      note: "app ready → 宿主就绪；今天 ≈ startHost 自身耗时，窗口挪到宿主之前后它包含开窗那段",
    },
    docToFcpMs: {
      values: docToFcp,
      median: docToFcp.length === 0 ? null : round1(median(docToFcp)),
      note: "文档创建 → 首次内容绘制：§15 里那两段地板的分界（之前是启动，之后是首帧上屏）",
    },
    interactiveToVisibleMs: { values: interactiveToVisible.map(round1), median: interactiveToVisible.length === 0 ? null : round1(median(interactiveToVisible)) },
    visibleToLcpMs: { values: visibleToLcp.map(round1), median: visibleToLcp.length === 0 ? null : round1(median(visibleToLcp)) },
    procToDeferStartMs: {
      values: deferStart.map(round1),
      median: deferStart.length === 0 ? null : round1(median(deferStart)),
      note: "首帧后收尾（托盘/协议注册/自启状态）开始时刻：必须晚于 FCP（《07》§16）",
    },
    procToDeferDoneMs: {
      values: deferDone.map(round1),
      median: deferDone.length === 0 ? null : round1(median(deferDone)),
      note: "收尾结束时刻；与上一格相减 = 这批工作自己的耗时",
    },
    budgetMs: LCP_BUDGET_MS,
    withinBudget: lcp.length > 0 && Math.max(...lcp) <= LCP_BUDGET_MS,
  };
  saveResult(REAL_WINDOW ? "lcp-window" : "lcp-headless", summary);
  report("perf/lcp", samples);
  expect(samples.every((sample) => sample.skeletonGoneAtInteractive), "到可交互时首屏骨架还留在 DOM 里").toBe(true);
  /*
   * 「首帧后收尾」的最小检查（《07》§16）：托盘 / hibot:// 注册 / 自启状态被推到首帧之后，
   * 靠的是 ready-to-show 加一条兜底定时器。两条都失效时它们会**静默不跑**——托盘没了，
   * 用户关掉窗口就再也找不回应用，而没有任何界面会报错。所以这里要断言它真的发生过。
   * 只在真窗口分支断言：无头下要等兜底定时器（2s），那时本用例可能已经在读日志了，会有竞态。
   */
  if (REAL_WINDOW) {
    expect(
      samples.every((sample) => sample.procToDeferStartMs !== null),
      "首帧后收尾（托盘/协议注册/自启状态）没有发生：ready-to-show 与兜底定时器都失效了",
    ).toBe(true);
  }
  console.log(
    "[perf/lcp] 中位：窗口 show " + String(summary.procToShownMs.median) +
      "ms／窗口可见(isVisible 上界) " + String(summary.procToVisibleMs.median) +
      "ms／文档 " + String(summary.procToDocMs.median) +
      "ms／可交互 " + String(summary.procToInteractiveMs.median) +
      "ms／FCP " + String(summary.procToFcpMs.median) +
      "ms／宿主就绪 " + String(summary.procToHostReadyMs.median) +
      "ms（ready→host " + String(summary.readyToHostMs.median) + "ms）／LCP " + String(summary.procToLcpMs.median) +
      "ms（预算 " + String(LCP_BUDGET_MS) + "ms，最大 " + String(lcp.length === 0 ? null : round1(Math.max(...lcp))) + "ms）",
  );
  console.log(
    "[perf/lcp] 拆分：文档→FCP 中位 " + String(summary.docToFcpMs.median) +
      "ms／可交互→FCP 中位 " + String(summary.interactiveToFcpMs.median) +
      "ms／FCP→LCP 中位 " + String(summary.fcpToLcpMs.median) +
      "ms（trace " + (TRACE_ENABLED ? "开" : "关") + "）",
  );
  /**
   * 这里**不做预算断言**，也不把断言搬进 perf.spec.ts：三次复测都没进线
   * （最乐观的一次 881ms），门禁只会 100% 红。这个 spec 的职责是把数报出来，
   * 让下一次改窗口显示时机/首帧内容量的人立刻看到三段各自动没动——
   * 为什么断言仍然不加、以及差距卡在哪，写在 perf.spec.ts 冷启动那一节的长注释里。
   */
});
