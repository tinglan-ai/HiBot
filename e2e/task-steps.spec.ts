import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 截图落在 .tmp/（gitignored）：步骤与产物那两块的排版直接看图核对 */
const SHOT_DIR = resolve(__dirname, "../.tmp");

/**
 * 多步骤任务与产物（HIB-068 后半截）的真机验收。
 *
 * 为什么这里自己起一个假网关，不用 HIBOT_MOCK_SCRIPT：内置的脚本化 Provider 只在
 * **第一次**请求里发起一个 tool_call，而这里要验的恰恰是"一轮里有两步"——
 * 先写文件、再跑一条转后台的长命令。假网关按请求里已经有几个 tool 结果往下走：
 * 还没结果 → 发计划里的第一个调用；有一个 → 第二个；够了 → 说一句话收尾。
 */

/**
 * 一条超过 5 秒的命令：5 秒窗口一过就转后台，任务中心才会有一条任务。
 * 长度刻意超过 120 字：步骤行的标签必须单行省略，不能把整条命令折行后把耗时挤出可视区。
 */
const LONG = `node -e "console.log('bg');setTimeout(() => {}, 60000)/*${"x".repeat(80)}*/"`;

function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

interface ScriptedCall {
  name: string;
  args: Record<string, unknown>;
}

async function startGateway(plan: ScriptedCall[]): Promise<{ baseURL: string; close: () => Promise<void> }> {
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
      let toolResults = 0;
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ role?: string }> };
        toolResults = (parsed.messages ?? []).filter((message) => message.role === "tool").length;
      } catch {
        // 读不出 body 就当第一轮：让它至少拿到计划里的第一个调用，失败信息才看得见
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const call = plan[toolResults];
      if (call === undefined) {
        res.end(frame({ content: "都办好了。" }, "stop"));
        return;
      }
      res.end(
        frame(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${toolResults + 1}`,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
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

interface Bridge {
  app: ElectronApplication;
  win: Page;
  origin: string;
  token: string;
}

/**
 * 启动并接到宿主上。
 *
 * 故意不设 HIBOT_MOCK_SCRIPT：要的是"用户自己配网关"这条真实路径，
 * 而假网关才是能一轮发两个工具调用的那个（见文件头）。
 */
async function launch(home: string): Promise<Bridge> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({ args: electronArgs(home), env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home } });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  const { origin, token } = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
  return { app, win, origin, token };
}

/** 认「/v1/tasks/<id>/steps」：id 是随机的，只能按路径形状认 */
function isStepsUrl(url: URL): boolean {
  return /\/v1\/tasks\/[^/]+\/steps$/.test(url.pathname);
}

function api(base: Bridge) {
  const headers = { authorization: `Bearer ${base.token}`, "content-type": "application/json" };
  return {
    put: (path: string, body: unknown) =>
      fetch(`${base.origin}${path}`, { method: "PUT", headers, body: JSON.stringify(body) }),
  };
}

/** 配好网关后必须重新加载：渲染器在挂载时读"模型配了没有"，否则启动向导会盖住对话区 */
async function configureModel(win: Page, base: Bridge, baseURL: string): Promise<void> {
  const saved = await api(base).put("/v1/settings/model", {
    baseURL,
    model: "test-model",
    apiKey: "sk-e2e-batch",
  });
  expect(saved.status).toBe(200);
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
}

/**
 * 把 navigator.clipboard 换成"立刻成功并把内容记下来"的假实现。
 *
 * 真实剪贴板在无头 Electron 里受权限与窗口焦点影响，时好时坏（cards.spec 踩过同一个坑），
 * 拿它当断言条件等于让用例随机翻红。copyText 真正调剪贴板那层由 lib/clipboard 覆盖。
 */
async function stubClipboard(win: Page): Promise<void> {
  await win.evaluate(() => {
    const w = window as unknown as { __copied: string[] };
    w.__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          w.__copied.push(text);
          return Promise.resolve();
        },
      },
    });
  });
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

/** 打开任务中心里唯一那条任务的详情 */
async function openOnlyTask(win: Page): Promise<void> {
  await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 40_000 });
  await win.locator("[data-testid=open-jobs]").click();
  await expect(win.locator("[data-testid=job-item]")).toHaveCount(1);
  await win.locator("[data-testid=job-view]").first().click();
}

test("任务详情：一步写文件 + 一步长命令，步骤两条都 ok、产物就是那个文件", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-steps-"));
  const report = "# 报告\n写完了一版\n";
  const gateway = await startGateway([
    { name: "write_file", args: { path: "report.md", content: report } },
    { name: "run_command", args: { command: LONG } },
  ]);
  let bridge: Bridge | undefined;
  try {
    bridge = await launch(home);
    const { win } = bridge;
    await configureModel(win, bridge, gateway.baseURL);

    // 这句话同时命中"写"与"跑"两类意图，两个工具才会都被投喂
    await say(win, "写一份报告，然后跑一下构建");
    await openOnlyTask(win);

    // 时间线还在（既有行为不能动），步骤与产物排在它下面
    await expect(win.locator("[data-testid=task-detail-timeline]")).toContainText("创建");

    await expect(win.locator("[data-testid=task-step]")).toHaveCount(2, { timeout: 20_000 });
    const steps = win.locator("[data-testid=task-step]");
    await expect(steps.nth(0)).toContainText("写文件");
    await expect(steps.nth(1)).toContainText("运行命令");
    // 状态落在 DOM 上（颜色不是唯一的信息载体），两条都该是 ok
    await expect(steps.nth(0)).toHaveAttribute("data-status", "ok");
    await expect(steps.nth(1)).toHaveAttribute("data-status", "ok");

    /*
     * 超长命令（120+ 字）是这条用例的重点：步骤行的标签要单行省略，
     * 耗时列不能被挤走，整行也不能被撑成两行——否则每一步都变成一块阅读障碍。
     */
    expect(LONG.length).toBeGreaterThanOrEqual(120);
    const longStep = steps.nth(1);
    await expect(longStep.locator(".job__step-ms")).toBeVisible();
    const layout = await longStep.evaluate((el) => {
      const label = el.querySelector(".job__step-label");
      const ms = el.querySelector(".job__step-ms");
      if (label === null || ms === null) throw new Error("步骤行缺标签或耗时");
      const row = el.getBoundingClientRect();
      const msBox = ms.getBoundingClientRect();
      return {
        rowHeight: row.height,
        lineHeight: Number.parseFloat(getComputedStyle(el).lineHeight),
        msWidth: msBox.width,
        msHeight: msBox.height,
        labelClipped: label.scrollWidth > label.clientWidth,
        title: el.getAttribute("title") ?? "",
        labelText: label.textContent ?? "",
      };
    });
    // 耗时既要有宽度也要有高度：display:none / 被压成 0 宽都算失败
    expect(layout.msWidth).toBeGreaterThan(0);
    expect(layout.msHeight).toBeGreaterThan(0);
    // 单行：步骤行的高度就是一行行高（允许 1px 亚像素误差）
    expect(layout.rowHeight).toBeLessThanOrEqual(layout.lineHeight + 1);
    // 长标签确实被省略（不是靠把行撑宽）；全量文本另有出口：title 必须包含完整标签
    expect(layout.labelClipped).toBe(true);
    expect(layout.title).toContain(layout.labelText);

    // 产物：只有写入的那个文件，而且磁盘上真的有它
    await expect(win.locator("[data-testid=task-artifact]")).toHaveCount(1);
    const artifact = win.locator("[data-testid=task-artifact]").first();
    await expect(artifact).toContainText("report.md");
    const written = join(home, "workspace", "report.md");
    expect(existsSync(written)).toBe(true);
    expect(readFileSync(written, "utf8")).toBe(report);
    // 大小读的是磁盘上的真实字节数（UTF-8：中文 3 字节一个）
    await expect(artifact).toContainText(`${Buffer.byteLength(report, "utf8")} B`);

    // 点路径就把**绝对路径**复制走（不打开文件）：复制出来的字符串必须能直接拿去用
    await stubClipboard(win);
    await artifact.locator(".job__artifact-path").click();
    await expect(artifact).toContainText("已复制");
    const copied = await win.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toBe(written);
    expect(readFileSync(copied[0] ?? "", "utf8")).toBe(report);

    // 顺手留一张图：这两块的排版只能看图核对
    await win.evaluate(() => {
      document.documentElement.dataset["motion"] = "reduced";
    });
    await win.screenshot({ path: join(SHOT_DIR, "task-steps.png") });
  } finally {
    await bridge?.app.close().catch(() => undefined);
    await gateway.close();
    cleanup(home);
  }
});

/**
 * 步骤接口打 500：页面不许出现「步骤（0）」「这一轮没有调用工具」。
 *
 * 这条钉的是"读失败被画成确实没有"——0 与旧值都在替一次失败背书。
 * 反向也验：接口恢复且产物确实是 0 时，必须写回「产物（0）」，不能把 0 一律藏掉。
 */
test("任务详情：步骤接口读失败时说「没读到」，不画「步骤（0）」和「这一轮没有调用工具」", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-steps-error-"));
  const gateway = await startGateway([{ name: "run_command", args: { command: LONG } }]);
  let bridge: Bridge | undefined;
  try {
    bridge = await launch(home);
    const { win } = bridge;
    await configureModel(win, bridge, gateway.baseURL);

    await say(win, "跑一下构建");
    // 自己拆开 openOnlyTask：route 必须在点开详情、第一次拉 steps 之前就挂上
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 40_000 });
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=job-item]")).toHaveCount(1);
    await win.route(isStepsUrl, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "INTERNAL", detail: "步骤接口被故意打回 500。" }),
      }),
    );
    await win.locator("[data-testid=job-view]").first().click();

    // 说"没读到"，而不是把空数组画成"确实没有"
    const stepsError = win.locator("[data-testid=task-steps-error]");
    await expect(stepsError).toBeVisible({ timeout: 10_000 });
    await expect(stepsError).toContainText("没读到");
    await expect(win.locator("[data-testid=task-steps]")).not.toContainText("这一轮没有调用工具");
    const artifactsError = win.locator("[data-testid=task-artifacts-error]");
    await expect(artifactsError).toBeVisible();
    await expect(artifactsError).toContainText("没读到");
    await expect(win.locator("[data-testid=task-artifacts]")).not.toContainText("这一轮没有写文件");
    // 标题里的 (N) 一个数字都不给：0 与旧值都不行
    await expect(win.locator("body")).not.toContainText("步骤（0）");
    await expect(win.locator("body")).not.toContainText("产物（0）");

    // 证据：亮 + 暗各一张，错误态下的这一块排版直接看图核对
    await win.evaluate(() => {
      document.documentElement.dataset["motion"] = "reduced";
    });
    await win.screenshot({ path: join(SHOT_DIR, "task-steps-read-error-light.png") });
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.screenshot({ path: join(SHOT_DIR, "task-steps-read-error-dark.png") });

    // 接口恢复：轮询会把真实数据读回来；0 个产物是有效信息，必须重新写出（0）
    await win.unroute(isStepsUrl);
    await expect(win.locator("[data-testid=task-step]")).toHaveCount(1, { timeout: 20_000 });
    await expect(win.locator("body")).toContainText("步骤（1）");
    await expect(win.locator("body")).toContainText("产物（0）");
  } finally {
    await bridge?.app.close().catch(() => undefined);
    await gateway.close();
    cleanup(home);
  }
});

test("任务详情：命令失败的那一步是 error，不是 ok", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-steps-fail-"));
  // 第一条必须先把任务建起来（转后台），第二条才有一个家可以挂
  const gateway = await startGateway([
    { name: "run_command", args: { command: LONG } },
    { name: "run_command", args: { command: "exit 1" } },
  ]);
  let bridge: Bridge | undefined;
  try {
    bridge = await launch(home);
    const { win } = bridge;
    await configureModel(win, bridge, gateway.baseURL);

    await say(win, "跑一下构建，再跑一条会失败的测试");
    await openOnlyTask(win);

    const steps = win.locator("[data-testid=task-step]");
    await expect(steps).toHaveCount(2, { timeout: 20_000 });
    await expect(steps.nth(0)).toHaveAttribute("data-status", "ok");
    await expect(steps.nth(1)).toHaveAttribute("data-status", "error");

    /**
     * 圆点的颜色必须真的分得开：状态只写在 data-status 上时，用户看到的仍然是两个一样的点。
     * 取 ::before 的计算色——圆点是伪元素，读元素的 backgroundColor 会拿到透明。
     */
    const dotOf = async (n: number): Promise<string> =>
      await steps.nth(n).evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
    const okDot = await dotOf(0);
    const errorDot = await dotOf(1);
    expect(okDot).not.toBe(errorDot);
    expect(errorDot).not.toBe("rgba(0, 0, 0, 0)");

    // 这一步真的没产出任何文件：失败的命令不写东西，也不该在产物里冒出来
    await expect(win.locator("[data-testid=task-artifact]")).toHaveCount(0);

    await win.evaluate(() => {
      document.documentElement.dataset["motion"] = "reduced";
    });
    await win.screenshot({ path: join(SHOT_DIR, "task-steps-error.png") });
  } finally {
    await bridge?.app.close().catch(() => undefined);
    await gateway.close();
    cleanup(home);
  }
});
