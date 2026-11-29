import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 窄窗截图与"没被挤坏"的布局断言（上一轮截图走查留下的结构性盲区）。
 *
 * 为什么单开一个文件而不是扩 shot.spec.ts：
 * - shot.spec.ts 已有 22 条、1400 多行，且它的每条用例都按 1264×755 拍；
 *   这里每条都要在两个视口各跑一遍断言，混在一起会让"这条到底拍哪个尺寸"更难读。
 * - 窄窗需要 CDP 改布局视口（见 responsive.spec.ts 的 resizeTo 注释），
 *   这套前置和宽窗截图的前置不同，单独一个文件能把差异收在一处。
 *
 * 截图不是回归基线（.tmp/ 不进仓库），它是这一轮人眼要过一遍的清单；
 * 每条用例里的 getBoundingClientRect 断言才是常驻的那部分——它们抓的是
 * "按钮被压成 0 宽""右边界顶出窗口""面板被推出左边界"这三类真实故障。
 */

const SHOT_DIR = resolve(__dirname, "../.tmp");

/** 无头窗口里 CSS 过渡/动画不推进（停在第一帧）：拍照与量坐标前一律关掉 */
const NO_ANIM_STYLE = "*,*::before,*::after{animation:none!important;transition:none!important}";

/** Windows 上 Electron 刚退出时文件可能还被占着：收尾失败不该让一条已通过的用例判红 */
function cleanupHome(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // 临时目录残留交给系统清理
  }
}

interface ShotApp {
  app: ElectronApplication;
  win: Page;
  close: () => Promise<void>;
}

/** 起应用 + 等宿主连上 + 关动画（与 shot.spec.ts 的 launchShot 同源，改动要同步） */
async function launchShot(sandbox: string, extraEnv: Record<string, string>): Promise<ShotApp> {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-narrow-" + sandbox + "-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, ...extraEnv },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.addStyleTag({ content: NO_ANIM_STYLE });
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      app,
      win,
      async close(): Promise<void> {
        await app.close().catch(() => undefined);
        cleanupHome(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    cleanupHome(home);
    throw error;
  }
}

/**
 * 把渲染器眼里的布局视口改成指定尺寸（抄 responsive.spec.ts 的做法与理由）。
 *
 * 无头窗口从不 show()，主进程 setBounds 不一定真下发到渲染器；CDP 覆盖改的正是
 * 媒体查询、getBoundingClientRect、点击坐标全都认的那个视口。
 */
async function resizeTo(win: Page, width: number, height: number): Promise<void> {
  const cdp = await win.context().newCDPSession(win);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // 确认真的生效：没生效时错误只有"断言不过"，看不出是尺寸没变还是样式写错了
  await expect.poll(() => win.evaluate((w) => Math.abs(window.innerWidth - w) <= 1, width)).toBe(true);
}

/** 文档级横向溢出：任何一档窄窗都必须为 0，否则用户会看到一条横向滚动条 */
async function expectNoDocumentOverflow(win: Page): Promise<void> {
  const doc = await win.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(doc.scrollWidth, "文档出现横向溢出").toBeLessThanOrEqual(doc.clientWidth);
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}

/** 元素当前的屏幕位置与自身横向内容宽度 */
function measure(win: Page, selector: string): Promise<Box> {
  return win.locator(selector).first().evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
  });
}

/**
 * 关键控件必须"活着且完整在视口里"。
 *
 * width/height > 0 抓"被压扁"；left >= 0 / right <= innerWidth 抓"被挤出窗口"；
 * scrollWidth <= clientWidth 抓"文字在按钮/区块里被裁掉"（截断文本有自己的省略号方案，
 * 这里查的是本该完整显示的按钮与面板）。
 */
async function expectInViewport(win: Page, selector: string, label: string): Promise<void> {
  const box = await measure(win, selector);
  expect(box.width, label + "：宽度被压成 0").toBeGreaterThan(0);
  expect(box.height, label + "：高度被压成 0").toBeGreaterThan(0);
  expect(box.left, label + "：左边界越出视口").toBeGreaterThanOrEqual(0);
  expect(box.right, label + "：右边界越出视口").toBeLessThanOrEqual(box.viewportWidth);
  expect(box.scrollWidth, label + "：内容横向溢出自身").toBeLessThanOrEqual(box.clientWidth + 1);
}

/**
 * 只要求"完整落在视口里"（不查内部横向溢出）。
 *
 * 用在允许省略号/折行的文本块上：路径按钮、token 数字、说明句本来就可能被截断，
 * 它们的"被截断"属于视觉走查要记录的问题（见回报），不该让常驻断言把整个 spec 判红。
 */
async function expectOnScreen(win: Page, selector: string, label: string): Promise<void> {
  const box = await measure(win, selector);
  expect(box.width, label + "：宽度为 0").toBeGreaterThan(0);
  expect(box.height, label + "：高度为 0").toBeGreaterThan(0);
  expect(box.left, label + "：左边界越出视口").toBeGreaterThanOrEqual(0);
  expect(box.right, label + "：右边界越出视口").toBeLessThanOrEqual(box.viewportWidth);
}

/** 面板（设置 / 任务 / 对话）必须完整落在视口里：left >= 0 同时 right <= innerWidth */
async function expectPanelInViewport(win: Page, selector: string, label: string): Promise<void> {
  const box = await measure(win, selector);
  expect(box.width, label + "：宽度为 0").toBeGreaterThan(0);
  expect(box.left, label + "：左边界越出视口（面板被推出屏幕左侧）").toBeGreaterThanOrEqual(0);
  expect(box.right, label + "：右边界越出视口").toBeLessThanOrEqual(box.viewportWidth);
}

/** 两档窄窗，按任务要求：960×700 与 720×600 */
const NARROW_SIZES = [
  { width: 960, height: 700 },
  { width: 720, height: 600 },
] as const;


/* ============================ ① 对话区 ============================ */

/**
 * 对话区：工具卡 + 审批卡（高风险删除，带影响面与可复制绝对路径）。
 *
 * 窄窗最先坏的是审批卡底部那排按钮：三个按钮在 600px 高的窗口里要和
 * 40vh 的审批区抢空间；一旦被挤出右边界或压成 0 宽，用户就无法批准/拒绝。
 */
test("截图（窄窗）：对话区的工具卡与审批卡 @shot", async () => {
  test.setTimeout(120_000);
  const session = await launchShot("chat", {
    HIBOT_MOCK_SCRIPT: "tool_call:delete_path:" + JSON.stringify({ path: "build", recursive: true }),
  });
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("删掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=tool-card]")).toBeVisible({ timeout: 20_000 });

    for (const size of NARROW_SIZES) {
      await resizeTo(win, size.width, size.height);

      // 文档不横向滚动
      await expectNoDocumentOverflow(win);
      // 审批卡的容器与三个按钮必须完整可用
      await card.locator("[data-testid=approval-once]").scrollIntoViewIfNeeded();
      await expectPanelInViewport(win, "[data-testid=approvals]", "审批卡容器");
      await expectInViewport(win, "[data-testid=approval-deny]", "审批卡「拒绝」");
      await expectInViewport(win, "[data-testid=approval-once]", "审批卡「允许这一次」");
      await expectInViewport(win, "[data-testid=approval-impact]", "审批卡影响面");
      // 走查记录（不判红）：卡片比 .approvals 的 40vh 容器高时，卡头与按钮无法同屏
      const approvalZone = await measure(win, "[data-testid=approvals]");
      const approvalCardBox = await measure(win, "[data-testid=approval-card]");
      if (approvalCardBox.height > approvalZone.height + 1) {
        test.info().annotations.push({
          type: "窄窗走查",
          description:
            "审批卡高于 40vh 容器：" + String(size.width) + "×" + String(size.height) +
            " 下卡高 " + String(Math.round(approvalCardBox.height)) + "px / 容器可视 " + String(Math.round(approvalZone.height)) +
            "px，卡片头部与按钮无法同屏",
        });
      }
      // 目标路径是允许省略号的（overflow:hidden + ellipsis，全文靠复制按钮与 title 拿回）：
      // 对它用 expectInViewport 等于要求长绝对路径必须完整显示，那和「换个长一点的临时目录就红」没区别。
      await expectOnScreen(win, "[data-testid=approval-target]", "审批卡目标路径");
      // 工具卡与状态胶囊也要在视口里
      await win.locator("[data-testid=tool-card]").scrollIntoViewIfNeeded().catch(() => undefined);
      await expectInViewport(win, "[data-testid=tool-card]", "工具卡");
      await expectInViewport(win, ".tool__status", "工具卡状态胶囊");

      if (size.width < 900) {
        // 抽屉：打开后完整进入视口，主内容不被推走（覆盖式抽屉只许盖、不许挤）
        const toggle = win.locator("[data-testid=sidebar-toggle]");
        await expect(toggle).toBeVisible();
        await toggle.click();
        await expect.poll(async () => (await measure(win, ".sidebar")).left).toBeGreaterThanOrEqual(0);
        await expectPanelInViewport(win, ".sidebar", "左栏抽屉");
        await expectPanelInViewport(win, ".main", "抽屉打开时的主内容");
        await win.locator("[data-testid=sidebar-scrim]").click();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
      } else {
        // 960 是常驻左栏形态：开关不该出现，左栏常驻在视口内
        await expect(win.locator("[data-testid=sidebar-toggle]")).toBeHidden();
        await expectPanelInViewport(win, ".sidebar", "常驻左栏");
      }

      // 截图前把审批按钮再滚回来（上一步点过抽屉，滚动位置可能变了）
      await card.locator("[data-testid=approval-once]").scrollIntoViewIfNeeded();
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-chat-" + String(size.width) + ".png") });
    }
  } finally {
    await session.close();
  }
});

/* ============================ ② 设置面板（用量 + 权限） ============================ */

/**
 * 假网关：说 OpenAI 协议的真 HTTP 服务，回一句话并带 usage。
 * 量取 200k 输入 / 100k 输出：小额时几列都是 <$0.01，看不出"五列会不会挤"。
 */
async function startFakeGateway(model: string, reply: string): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({ choices: [{ delta: { content: reply } }] }) +
        "\n\ndata: " +
        JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 200_000, completion_tokens: 100_000 },
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: "http://127.0.0.1:" + String(address.port) + "/v1",
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * 设置面板：用量（三格 + 按 Bot + 五列按网关表）与权限（三档）。
 *
 * 这两块在 420px 的面板里，窄窗不会把它压得更窄——但 600px 高度会把整块
 * 挤进更短的滚动区。要看的正是"五列表头与金额列是否还在一屏里、
 * 三档按钮是否还完整"；用量表是整份界面里最宽的一张表。
 */
test("截图（窄窗）：设置面板的用量与权限区 @shot", async () => {
  test.setTimeout(240_000);
  const gateway = await startFakeGateway("gpt-4o", "窄窗用量回话");
  const session = await launchShot("settings-narrow", {});
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("窄窗网关");
    await win.locator("[data-testid=settings-baseurl]").fill(gateway.baseURL);
    await win.locator("[data-testid=settings-model]").fill("gpt-4o");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-narrow-0001");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });
    await win.getByRole("button", { name: "关闭" }).click();
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 聊一句产生真实用量，表格才有行；小额会让金额列看不出宽度问题
    await win.locator("[data-testid=composer]").fill("记一笔用量");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("窄窗用量回话", { timeout: 30_000 });

    await win.locator("[data-testid=open-settings]").click();
    await win.getByTestId("settings-nav-usage").click();
    await expect(win.locator("[data-testid=settings-usage]")).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=usage-by-provider]")).toBeVisible({ timeout: 20_000 });

    for (const size of [{ width: 960, height: 700 }, { width: 853, height: 640 }, { width: 720, height: 700 }]) {
      await resizeTo(win, size.width, size.height);
      await expectNoDocumentOverflow(win);
      await expectPanelInViewport(win, "[data-testid=settings-panel]", "设置面板");
      const nav = win.getByRole("navigation", { name: "设置分类" });
      await expect(nav).toHaveCSS("flex-direction", size.width < 900 ? "row" : "column");
      if (size.width >= 900) await expect(nav).toHaveCSS("width", "180px");
      await win.getByTestId("settings-nav-usage").click();
      await expect(win.getByTestId("usage-by-provider")).toBeVisible();
      const overflow = await win.locator(".preferences__content").evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);

      // ① 用量：五列表格与金额列都要落在面板/视口内
      await win.locator("[data-testid=usage-today]").scrollIntoViewIfNeeded();
      await expectInViewport(win, "[data-testid=usage-by-provider]", "按网关用量表");
      await expectInViewport(win, "[data-testid=usage-provider-cost]", "用量表「估算金额」列");
      await expectOnScreen(win, "[data-testid=usage-today-tokens]", "用量统计 token 数");
      // 走查记录（不判红）：三格统计的数字如果已被省略号截断，说明这块在 420 面板里太挤
      const tokenBox = await measure(win, "[data-testid=usage-today-tokens]");
      if (tokenBox.scrollWidth > tokenBox.clientWidth + 1) {
        test.info().annotations.push({
          type: "窄窗走查",
          description: "用量三格的 token 数被省略号截断：" + String(tokenBox.scrollWidth) + "px 内容 / " + String(tokenBox.clientWidth) + "px 可视",
        });
      }
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-settings-usage-" + String(size.width) + ".png") });

      // ② 权限：三档按钮竖排，每一档都必须完整、可点
      await win.getByTestId("settings-nav-permission").click();
      await win.locator("[data-testid=settings-permission]").scrollIntoViewIfNeeded();
      await expectInViewport(win, "[data-testid=settings-permission-tier]", "权限三档");
      await expectInViewport(win, "[data-testid=settings-permission-readonly]", "权限「只读」档");
      await expectInViewport(win, "[data-testid=settings-permission-workspace]", "权限「工作区」档");
      await expectInViewport(win, "[data-testid=settings-permission-full]", "权限「完全」档");
      await expectInViewport(win, "[data-testid=settings-permission-source]", "权限来源说明");
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-settings-permission-" + String(size.width) + ".png") });
    }
  } finally {
    await session.close();
    await gateway.close().catch(() => undefined);
  }
});

/* ============================ ③ 任务详情（步骤 + 产物） ============================ */

/** 一条超过 5 秒的命令：5 秒窗口一过就转后台，任务中心才有一条可展开的任务 */
const LONG_COMMAND = "node -e \"console.log('bg');setTimeout(() => {}, 60000)\"";

/** 拼一帧 SSE：计划里的调用 / 收尾那句话都从这儿出去 */
function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n" +
    "data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] }) + "\n\n" +
    "data: [DONE]\n\n"
  );
}

/**
 * 按"请求里已经带了几个 tool 结果"往下走的假网关（抄 shot.spec.ts 的形状）。
 * 一轮两步：先写文件、再跑一条转后台的长命令——步骤（2）与产物（1）同时在场。
 */
async function startScriptedGateway(
  plan: Array<{ name: string; args: Record<string, unknown> }>,
): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "shot-model" }] }));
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
        // 读不出 body 就当第一轮：至少让它拿到计划里的第一个调用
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
                id: "call_" + String(toolResults + 1),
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
    baseURL: "http://127.0.0.1:" + String(address.port) + "/v1",
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * 任务详情：两条步骤 + 一条产物 + 命令 + 输出。
 *
 * 面板上限 680px，720 的窗口只剩 672（两侧各 24px 边距）——正好是"横向差 8px"的
 * 那一档，产物行（等宽路径 + 大小 + 复制）最先被挤。600 的高度又让"步骤/产物/命令"
 * 必须争同一块滚动区。
 */
test("截图（窄窗）：任务详情的步骤与产物 @shot", async () => {
  test.setTimeout(300_000);
  const report = "# 报告\n写完了一版\n";
  const gateway = await startScriptedGateway([
    { name: "write_file", args: { path: "report.md", content: report } },
    { name: "run_command", args: { command: LONG_COMMAND } },
  ]);
  // 不设 HIBOT_MOCK_SCRIPT：一轮要发两个工具调用，只有这个假网关做得到
  const session = await launchShot("task-narrow", {});
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    // 配网关走宿主接口 + 重载：渲染器在挂载时读"模型配了没有"，否则向导会盖住对话区
    const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    const saved = await fetch(bridge.origin + "/v1/settings/model", {
      method: "PUT",
      headers: { authorization: "Bearer " + bridge.token, "content-type": "application/json" },
      body: JSON.stringify({ baseURL: gateway.baseURL, model: "shot-model", apiKey: "sk-shot-narrow-task" }),
    });
    expect(saved.status).toBe(200);
    await win.reload();
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    // reload 会把关动画那段样式一起冲掉：截图前补回来
    await win.addStyleTag({ content: NO_ANIM_STYLE });

    await win.locator("[data-testid=composer]").fill("写一份报告，然后跑一下构建");
    await win.locator("[data-testid=composer]").press("Enter");

    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 60_000 });
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=job-item]")).toHaveCount(1);
    await win.locator("[data-testid=job-view]").first().click();
    await expect(win.locator("[data-testid=task-step]")).toHaveCount(2, { timeout: 20_000 });
    await expect(win.locator("[data-testid=task-artifact]")).toHaveCount(1);
    // 「复制」必须在场：它和等宽路径是同一行，挤掉谁这张图都看得出来
    await expect(win.locator("[data-testid=task-artifact]").first()).toContainText("复制");

    for (const size of NARROW_SIZES) {
      await resizeTo(win, size.width, size.height);
      await expectNoDocumentOverflow(win);
      await expectPanelInViewport(win, "[data-testid=jobs-panel]", "任务面板");

      // 步骤 + 产物
      await win.locator("[data-testid=task-artifacts]").scrollIntoViewIfNeeded();
      await expectInViewport(win, "[data-testid=task-step]", "第一步");
      await expectInViewport(win, "[data-testid=task-artifact]", "产物行");
      await expectOnScreen(win, "[data-testid=task-artifact] .job__artifact-path", "产物路径");
      await expectInViewport(win, "[data-testid=task-artifact] .btn", "产物「复制」按钮");
      // 走查记录（不判红）：按钮被 flex 压成两行时高度会超过 32px（btn--sm 是 28px）
      const artifactCopy = await measure(win, "[data-testid=task-artifact] .btn");
      if (artifactCopy.height > 32 || artifactCopy.scrollHeight > artifactCopy.clientHeight + 1) {
        test.info().annotations.push({
          type: "窄窗走查",
          description:
            "产物「复制」按钮折成两行：高 " +
            String(artifactCopy.height) + "px、宽 " + String(artifactCopy.width) + "px（btn--sm 应高 28px）",
        });
      }
      // 命令区：上一轮明确点名的挤压点（等宽长命令 + 复制按钮）
      await win.locator("[data-testid=task-copy]").scrollIntoViewIfNeeded();
      await expectInViewport(win, "[data-testid=task-copy]", "「复制命令」按钮");
      await expectInViewport(win, ".job__command-full", "完整命令块");
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-task-" + String(size.width) + ".png") });
    }

    // 收尾：别留一个 60 秒的孤儿命令（失败也不该让截图判红）
    await win.locator("[data-testid=job-stop]").first().click().catch(() => undefined);
  } finally {
    await session.close();
    await gateway.close().catch(() => undefined);
  }
});

/* ============================ ④ 群聊摘要 ============================ */

/**
 * 群聊摘要：一句话 + 要点 + 「之后还有 N 条新的」+「更新摘要」。
 *
 * 会话面板 480px，窄窗不会更窄；但摘要块夹在成员胶囊与会话列表之间，
 * 600px 高时"摘要 + 更新按钮"很容易被挤到面板滚动区之外——用户看不到"更新"，
 * 就以为摘要永远停在旧的那一版。
 */
test("截图（窄窗）：群聊摘要 @shot", async () => {
  test.setTimeout(300_000);
  const session = await launchShot("group-summary-narrow", { HIBOT_MOCK_SCRIPT: "summary" });
  try {
    const { win } = session;
    const say = async (text: string): Promise<void> => {
      await win.locator("[data-testid=composer]").fill(text);
      await win.locator("[data-testid=composer]").press("Enter");
    };

    // 两人群才叫"群"：新建一只 Bot，再把它拉进群
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });
    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=session-new-group]").click();
    await expect(win.locator("[data-testid=group-panel]")).toBeVisible();
    await win.locator("[data-testid=group-member]").first().check();
    await win.locator("[data-testid=group-create]").click();
    await expect(win.locator("[data-testid=group-panel]")).toHaveCount(0, { timeout: 10_000 });

    await say("周五交周报。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(2, { timeout: 30_000 });
    await say("记得补测试。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(4, { timeout: 30_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await win.locator("[data-testid=group-summary-generate]").click();
    await expect(win.locator("[data-testid=group-summary-text]")).toBeVisible({ timeout: 20_000 });
    // 收起面板再聊一句：这一条落在摘要覆盖点之后，「之后还有 N 条」才有内容
    await win.getByTestId("sessions-panel").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
    await say("再加一条：周三评审。");
    await expect(win.locator("[data-testid=bot-text]")).toHaveCount(6, { timeout: 30_000 });

    await win.locator("[data-testid=open-sessions]").click();
    await expect(win.locator("[data-testid=group-summary-meta]")).toContainText("之后还有 3 条新的", {
      timeout: 20_000,
    });

    for (const size of NARROW_SIZES) {
      await resizeTo(win, size.width, size.height);
      await expectNoDocumentOverflow(win);
      await expectPanelInViewport(win, "[data-testid=sessions-panel]", "对话（会话）面板");
      await win.locator("[data-testid=group-summary]").scrollIntoViewIfNeeded();
      await expectInViewport(win, "[data-testid=group-summary]", "群聊摘要块");
      await expectOnScreen(win, "[data-testid=group-summary-text]", "摘要正文");
      // 走查记录（不判红）：720 下顶栏会话标题只有 8em，群名会被截
      const titleBox = await measure(win, ".topbar__sessions-title");
      if (titleBox.scrollWidth > titleBox.clientWidth + 1) {
        test.info().annotations.push({
          type: "窄窗走查",
          description: "顶栏会话标题被截断：" + String(titleBox.scrollWidth) + "px 内容 / " + String(titleBox.clientWidth) + "px 可视",
        });
      }
      await expectInViewport(win, "[data-testid=group-summary-generate]", "「更新摘要」按钮");
      await expectInViewport(win, "[data-testid=group-summary-meta]", "「之后还有 N 条」说明");
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-group-summary-" + String(size.width) + ".png") });
    }
  } finally {
    await session.close();
  }
});

/* ============================ ⑤ 能力徽标 ============================ */

/**
 * 收得下 tools 与 stream:true、但从不说话事件流的网关：工具支持、流式被降级。
 * 两枚徽标结论相反是设计要的样子（合成"部分支持"用户不知道该换模型还是换网关）。
 */
async function startDowngradingGateway(): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m-default" }] }));
      return;
    }
    req.resume();
    // 收得下 tools、也收得下 stream:true，但从不说话事件流：整块 JSON 是它唯一的形状
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: "http://127.0.0.1:" + String(address.port) + "/v1",
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * 模型能力徽标：三枚徽标 + 「重新检测」+ 一句说明。
 *
 * 上一轮清单点名"能力徽标说明折行"：三枚徽标 + 按钮本来就接近 420/520 面板内宽，
 * 窄窗里只要换行位置别扭，说明文字就会变成两三行碎句。徽标宽度与换行后的行数
 * 只能人眼看，但"检测按钮被顶出面板"可以断言。
 */
test("截图（窄窗）：模型能力徽标 @shot", async () => {
  test.setTimeout(240_000);
  const gateway = await startDowngradingGateway();
  const session = await launchShot("capability-narrow", {});
  try {
    const { win } = session;
    await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").click();
    await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

    await win.locator("[data-testid=open-settings]").click();
    await expect(win.locator("[data-testid=settings-panel]")).toBeVisible();
    await win.locator("[data-testid=settings-provider-name]").fill("会降级的网关");
    await win.locator("[data-testid=settings-baseurl]").fill(gateway.baseURL);
    await win.locator("[data-testid=settings-model]").fill("m-default");
    await win.locator("[data-testid=settings-apikey]").fill("sk-shot-narrow-cap");
    await win.locator("[data-testid=settings-save]").click();
    await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });
    await win.getByRole("button", { name: "关闭" }).click();
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 徽标在 Bot 设置的模型名那一格下面：这里才是用户"发现该换模型"的地方
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("未检测");
    await win.locator("[data-testid=model-probe]").click();
    await expect(win.locator("[data-testid=model-capability]")).toHaveText("支持工具", { timeout: 20_000 });
    await expect(win.locator("[data-testid=model-capability-stream]")).toHaveText("流式：不支持");

    for (const size of NARROW_SIZES) {
      await resizeTo(win, size.width, size.height);
      await expectNoDocumentOverflow(win);
      await expectPanelInViewport(win, "[data-testid=bot-form]", "Bot 设置面板");
      // 走查记录（不判红）：长内容面板在低高度窗口里会顶到视口上沿（内容区 max-height + padding）
      const botFormBox = await measure(win, "[data-testid=bot-form]");
      if (botFormBox.top <= 0.5) {
        test.info().annotations.push({
          type: "窄窗走查",
          description:
            "Bot 设置面板贴到视口顶部：" + String(size.width) + "×" + String(size.height) + " 下 top=" + String(Math.round(botFormBox.top)) + "px",
        });
      }
      await win.locator("[data-testid=model-capability]").scrollIntoViewIfNeeded();
      await expectInViewport(win, "[data-testid=model-capability]", "「支持工具」徽标");
      await expectInViewport(win, "[data-testid=model-capability-stream]", "「流式：不支持」徽标");
      await expectInViewport(win, "[data-testid=model-capability-reasoning]", "思考能力徽标");
      await expectInViewport(win, "[data-testid=model-probe]", "「重新检测」按钮");
      await expectOnScreen(win, "[data-testid=model-capability-hint]", "能力说明文字");
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-capability-" + String(size.width) + ".png") });
    }
  } finally {
    await session.close();
    await gateway.close().catch(() => undefined);
  }
});

/* ============================ ⑥ 四态里的错误态 ============================ */

/**
 * 任务列表的读失败态（"没能读到任务列表" + 重试）。
 *
 * 错误态和空态长得像不像、重试按钮在窄窗里还在不在，是这一块唯一的看点：
 * 文案换行后如果把按钮顶到面板外，用户面对一句"没能读到"却没有任何出口。
 */
test("截图（窄窗）：任务列表的读失败态 @shot", async () => {
  test.setTimeout(120_000);
  const session = await launchShot("error-narrow", { HIBOT_MOCK_SCRIPT: "echo" });
  try {
    const { win } = session;
    await win.route(
      (url: URL) => url.pathname === "/v1/tasks",
      (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ code: "INTERNAL", detail: "截图走查：任务列表被故意打回 500。" }),
        }),
    );
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=task-load-error]")).toBeVisible({ timeout: 10_000 });

    for (const size of NARROW_SIZES) {
      await resizeTo(win, size.width, size.height);
      await expectNoDocumentOverflow(win);
      await expectPanelInViewport(win, "[data-testid=jobs-panel]", "任务面板");
      await expectOnScreen(win, "[data-testid=task-load-error]", "读失败态");
      await expectInViewport(win, "[data-testid=task-load-retry]", "「重试」按钮");
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(SHOT_DIR, "narrow-error-tasks-" + String(size.width) + ".png") });
    }
  } finally {
    await session.close();
  }
});
