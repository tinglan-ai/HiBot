import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = resolve(__dirname, "../.tmp");

/**
 * 首帧骨架的主题必须跟**窗口底色**同源（ui.json 里解析好的 light|dark），
 * 而不是系统偏好。这里只验交叉组合——两边答案相反时才能看出认的是哪一个：
 * ① 用户选深色、系统浅色；② 用户选浅色、系统深色。
 *
 * 骨架只在 React 第一次提交前活几百毫秒，等页面加载完再读必然已被摘掉。
 * 所以在页面脚本之前挂一个 MutationObserver，在骨架节点一出现时就记下它的计算色；
 * 这个值就是用户首帧看到的那块灰。真渲染断言比读 CSS 文本更硬（后者由单测覆盖）。
 */

interface SkeletonCapture {
  /** 骨架出现那一刻 <html> 上的 data-theme：空串 = preload 没交付主题 */
  theme: string;
  /** .boot-skeleton__block 的计算底色 */
  blockBg: string;
  /** <html> 的计算底色（窗口底色由它铺满） */
  htmlBg: string;
  /** 模拟的系统偏好是否深色：用来证明这一轮确实是交叉组合 */
  mediaDark: boolean;
}

/** 注入到页面里的观察者。必须是自包含函数：Playwright 会把它序列化到渲染进程。 */
function watchSkeleton(): void {
  let recorded = false;
  const onMutation = (): void => {
    if (recorded) return;
    const block = document.querySelector(".boot-skeleton__block");
    if (block === null) return;
    recorded = true;
    const root = document.documentElement;
    (window as unknown as { __hibotSkeleton?: SkeletonCapture }).__hibotSkeleton = {
      theme: root.getAttribute("data-theme") ?? "",
      blockBg: getComputedStyle(block).backgroundColor,
      htmlBg: getComputedStyle(root).backgroundColor,
      mediaDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    };
    observer.disconnect();
  };
  // 文档创建时骨架还没解析出来；等它进 DOM 的那一次微任务立即取材，早于入口包执行
  const observer = new MutationObserver(onMutation);
  onMutation();
  observer.observe(document, { childList: true, subtree: true });
}

/** 装好观察者再刷新：第一趟页面加载已经错过了骨架，只有 reload 能重放首帧 */
async function captureSkeleton(win: Page): Promise<SkeletonCapture> {
  await win.reload({ waitUntil: "domcontentloaded" });
  return win.evaluate(() => (window as unknown as { __hibotSkeleton?: SkeletonCapture }).__hibotSkeleton ?? null) as Promise<SkeletonCapture>;
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

async function launch(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/** getBackgroundColor 可能带 alpha（#130e0cff），只比 RGB 部分 */
function rgb(value: string | undefined): string {
  return (value ?? "").toLowerCase().slice(0, 7);
}

function backgroundColor(app: ElectronApplication): Promise<string | undefined> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBackgroundColor());
}

/** 关掉脚本的探针页里取字符串（与 e2e/shot.spec.ts 的取法相同：Playwright 注入进不去） */
async function valueOverCdp(
  session: { send: (method: string, params?: object) => Promise<unknown> },
  expression: string,
): Promise<string> {
  const result = await session.send("Runtime.evaluate", { expression, returnByValue: true });
  const value = (result as { result?: { value?: unknown } }).result?.value;
  return typeof value === "string" ? value : "";
}

/**
 * 截图证据：用一扇关掉脚本的探针窗口直接渲染 index.html 的骨架。
 *
 * 为什么不在真窗口里截图：骨架几百毫秒就被 React 摘掉，无头下动画/合成又慢，
 * 抓真窗口等于赌时序。探针页拿到的是同一份 index.html（几何与配色完全相同），
 * 再按 preload 会写的那样给 <html> 打 data-theme，拍到的就是交叉组合下的首帧。
 * 计算色先断言再拍，避免"图是拍了，但拍的是另一套颜色"。
 */
async function shootSkeleton(
  app: ElectronApplication,
  input: { theme: "light" | "dark"; background: string; systemScheme: "light" | "dark"; file: string },
): Promise<void> {
  const view = await app.evaluate(({ BrowserWindow }) => {
    const first = BrowserWindow.getAllWindows()[0];
    if (first === undefined) throw new Error("主窗口没找到");
    const [width, height] = first.getSize();
    return { width, height, url: first.webContents.getURL() };
  });
  const opened = app.waitForEvent("window");
  const probeId = await app.evaluate(
    ({ BrowserWindow }, args) => {
      const probe = new BrowserWindow({
        width: args.width,
        height: args.height,
        show: false,
        backgroundColor: args.background,
        webPreferences: { javascript: false, contextIsolation: true, nodeIntegration: false },
      });
      void probe.loadURL(args.url);
      return probe.id;
    },
    { ...view, background: input.background },
  );
  const probe = await opened;
  try {
    await probe.waitForLoadState("domcontentloaded");
    const cdp = await app.context().newCDPSession(probe);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: input.systemScheme }],
    });
    await cdp.send("Runtime.evaluate", {
      expression: `document.documentElement.dataset.theme = ${JSON.stringify(input.theme)}`,
    });
    const expectedBlock = input.theme === "dark" ? "rgb(107, 97, 86)" : "rgb(231, 225, 222)";
    expect(await valueOverCdp(cdp, "getComputedStyle(document.querySelector('.boot-skeleton__block')).backgroundColor")).toBe(
      expectedBlock,
    );
    await probe.screenshot({ path: join(SHOT_DIR, input.file) });
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.fromId(id)?.destroy();
    }, probeId);
  }
}

test("用户选深色 + 系统浅色：骨架块是暗色那套，和窗口底色一致", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-skeleton-dark-"));
  // ui.json 是主进程建窗口前读的"用户显式选择"；系统偏好留给 CDP 模拟成相反的浅色
  writeFileSync(join(home, "ui.json"), JSON.stringify({ theme: "dark" }), "utf8");
  const { app, win } = await launch(home);
  try {
    await win.emulateMedia({ colorScheme: "light" });
    await win.addInitScript(watchSkeleton);
    const captured = await captureSkeleton(win);
    // 先确认这一轮确实是"系统浅色"：否则这条用例只是普通深色路径，验不出交叉组合
    expect(captured.mediaDark).toBe(false);
    // preload 必须在骨架出现之前就把主题打上（空串 = 又退回系统偏好，浅色块会压深底）
    expect(captured.theme).toBe("dark");
    expect(captured.blockBg).toBe("rgb(107, 97, 86)");
    expect(captured.htmlBg).toBe("rgb(19, 14, 12)");
    // 窗口底色与骨架同源：主进程读的是同一份 ui.json
    expect(rgb(await backgroundColor(app))).toBe("#130e0c");
  } finally {
    await app.close();
    cleanup(home);
  }
});

test("用户选浅色 + 系统深色：骨架块是浅色那套，不被媒体查询染黑", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-skeleton-light-"));
  writeFileSync(join(home, "ui.json"), JSON.stringify({ theme: "light" }), "utf8");
  const { app, win } = await launch(home);
  try {
    await win.emulateMedia({ colorScheme: "dark" });
    await win.addInitScript(watchSkeleton);
    const captured = await captureSkeleton(win);
    expect(captured.mediaDark).toBe(true);
    expect(captured.theme).toBe("light");
    expect(captured.blockBg).toBe("rgb(231, 225, 222)");
    expect(captured.htmlBg).toBe("rgb(250, 247, 245)");
    expect(rgb(await backgroundColor(app))).toBe("#faf7f5");
  } finally {
    await app.close();
    cleanup(home);
  }
});

test("截图：骨架在两套交叉主题下各自一致 @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-skeleton-shot-"));
  const { app } = await launch(home);
  try {
    await shootSkeleton(app, {
      theme: "dark",
      background: "#130e0c",
      systemScheme: "light",
      file: "skeleton-theme-dark-ui-light-system.png",
    });
    await shootSkeleton(app, {
      theme: "light",
      background: "#faf7f5",
      systemScheme: "dark",
      file: "skeleton-theme-light-ui-dark-system.png",
    });
  } finally {
    await app.close();
    cleanup(home);
  }
});
