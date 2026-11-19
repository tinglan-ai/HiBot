import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 截图落在 .tmp/（gitignored）：合并卡的排版、红条、筛选行都能直接看图核对 */
const SHOT_DIR = resolve(__dirname, "../.tmp");

/**
 * 批量审批（HIB-119 剩余）与审批中心筛选（HIB-062）的真机验收。
 *
 * 为什么这里自己起一个假网关，不用 HIBOT_MOCK_SCRIPT：内置 mock 一次只回**一个**
 * tool_call，而这条支线验证的恰恰是"多条待审批同时挂着"。假网关按请求里有没有
 * tool 结果分流：新回合 → 要一次 delete_path；拿到工具结果之后 → 说一句话收尾。
 */
const frame = (delta: Record<string, unknown>, finish: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
  "data: [DONE]\n\n";

async function startGateway(): Promise<{ baseURL: string; close: () => Promise<void> }> {
  // 每次工具调用给一个不同的路径：三条待审批必须是三个不同的目标，才看得出合并卡列了三条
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
        // body 读不出来时当成新回合：让它至少拿到一次工具调用，失败信息才看得见
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (roles.includes("tool")) {
        // 已经有 tool 结果 = 用户决定过了，这一轮该收尾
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
                function: { name: "delete_path", arguments: JSON.stringify({ path: `dir-${issued}` }) },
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

async function launch(home: string): Promise<ElectronApplication> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 故意不设 HIBOT_MOCK_SCRIPT：要的是"用户自己配网关"这条真实路径
  return electron.launch({ args: electronArgs(home), env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home } });
}

interface Bridge {
  win: Page;
  origin: string;
  token: string;
}

async function bridge(app: ElectronApplication): Promise<Bridge> {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  const { origin, token } = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
  return { win, origin, token };
}

/** 直接打宿主接口做准备：建 Bot、建群这类前置不该靠点界面来完成 */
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

async function configureModel(base: Bridge, baseURL: string): Promise<void> {
  const saved = await api(base).put("/v1/settings/model", { baseURL, model: "test-model", apiKey: "sk-e2e-batch" });
  expect(saved.status).toBe(200);
}

async function createAgent(base: Bridge, name: string): Promise<string> {
  const res = await api(base).post("/v1/agents", { name });
  expect(res.status).toBe(201);
  const { agent } = (await res.json()) as { agent: { id: string } };
  return agent.id;
}

/** 默认 Bot。名字变了这条用例就该响，而不是悄悄拿错一个 Bot 去建群 */
async function primaryAgent(base: Bridge): Promise<string> {
  const list = (await (await api(base).get("/v1/agents")).json()) as {
    agents: Array<{ id: string; name: string }>;
  };
  const first = list.agents[0];
  expect(first?.name).toBe("HiBot");
  if (first === undefined) throw new Error("没有默认 Bot");
  return first.id;
}

/**
 * 配好网关之后重新加载一次界面。
 *
 * 渲染器是在挂载时读"模型配了没有"的：只改接口不重新加载，启动向导会留着并盖住对话区——
 * 键盘输入还能打进去，点卡片时才发现点不着（实测踩到过，Playwright 报
 * "onboarding intercepts pointer events"）。
 */
async function reloadConfigured(win: Page): Promise<void> {
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
}

/**
 * 截图前把动效关掉（应用内就有这个开关：<html data-motion="reduced">）。
 *
 * 为什么必须关：headless 窗口不推进 CSS 动画，遮罩会永远停在淡入第一帧
 * （opacity:0）。不关的话截出来的是"面板根本不存在"的一张图——
 * 而点击其实照常生效，只在图上看不出来。
 */
async function settleForShot(win: Page): Promise<void> {
  await win.evaluate(() => {
    document.documentElement.dataset["motion"] = "reduced";
  });
  await win.waitForTimeout(100);
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

interface GroupScene {
  app: ElectronApplication;
  gateway: { close: () => Promise<void> };
  home: string;
  win: Page;
}

/**
 * 造出"三条同类待审批同时挂着"的现场，这是合并卡唯一成立的时机。
 *
 * 为什么用三人群聊：宿主是**一条一条**等审批的（回合在等决定时不会往下走），
 * 所以单聊里同一时刻只会有一张卡；群聊按并发池跑，三只 Bot 才会同时挂起。
 */
async function openGroupWithPendingDeletes(): Promise<GroupScene> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-batch-"));
  const gateway = await startGateway();
  const app = await launch(home);
  try {
    const base = await bridge(app);
    await configureModel(base, gateway.baseURL);

    // 三个参与者：默认 Bot + 两个同事。群聊并发上限就是 3，正好凑出"三条同时挂起"
    const zhou = await createAgent(base, "小周");
    const li = await createAgent(base, "老李");
    const primary = await primaryAgent(base);
    const created = await api(base).post("/v1/sessions", {
      agentId: primary,
      title: "一起删目录",
      participantIds: [zhou, li],
    });
    expect(created.status).toBe(201);

    const { win } = base;
    // 群是用接口建的：重新加载一次，界面才会按宿主的"最近会话"落到这个群上
    await reloadConfigured(win);
    await expect(win.locator("[data-testid=group-badge]")).toContainText("3", { timeout: 20_000 });

    await say(win, "把这三个目录删掉");
    // 三条待审批同时挂着：这是合并卡的成立条件（只有一条时不该合并）
    await expect(win.locator("[data-testid=approval-badge]")).toHaveText("3", { timeout: 30_000 });
    return { app, gateway, home, win };
  } catch (error) {
    await app.close().catch(() => {});
    await gateway.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
    throw error;
  }
}

async function closeScene(scene: GroupScene): Promise<void> {
  await scene.app.close();
  await scene.gateway.close();
  rmSync(scene.home, { recursive: true, force: true });
}

test("同一个群里三个 Bot 同时要删东西：审批中心合成一张卡，一次全部拒绝", async () => {
  const scene = await openGroupWithPendingDeletes();
  try {
    const { win } = scene;
    await win.locator("[data-testid=open-approvals]").click();
    const stack = win.locator("[data-testid=approval-stack]");
    await expect(stack).toHaveCount(1, { timeout: 20_000 });
    // 三条合成一行待办：不再是一张一张数
    await expect(win.locator("[data-testid=pending-item]")).toHaveCount(1);
    await expect(stack.locator("[data-testid=approval-stack-label]")).toHaveText("3 个同类操作 · 删除");

    // 展开后一条一行，各自的路径都在——合并省的是点击，不是信息
    await expect(stack.locator("[data-testid=approval-stack-row]")).toHaveCount(3);
    const targets = await stack.locator("[data-testid=approval-stack-target]").allTextContents();
    for (const index of [1, 2, 3]) {
      expect(targets.some((item) => item.includes(`dir-${index}`))).toBe(true);
    }

    // 高风险行左边那道 3px 红条，和会话里的审批卡同一档
    const barWidth = await win
      .locator("[data-testid=pending-item]")
      .first()
      .evaluate((element) => getComputedStyle(element).borderLeftWidth);
    expect(barWidth).toBe("3px");

    // 没有「全部记住」：批量记住等于一次放弃三次确认
    await expect(stack.locator("[data-testid=approval-stack-always]")).toHaveCount(0);

    await settleForShot(win);
    await win.screenshot({ path: resolve(SHOT_DIR, "approvals-batch-merged.png") });

    await win.locator("[data-testid=approval-stack-deny-all]").click();
    await expect(win.locator("[data-testid=pending-item]")).toHaveCount(0, { timeout: 30_000 });
    // 会话里那三张卡也要一起消失（批量拒绝是逐条真拒绝，不是只关掉合并卡）
    await expect(win.locator("[data-testid=approval-card]")).toHaveCount(0, { timeout: 30_000 });

    // 三个工具卡都落到「已拒绝」：逐条发出去，一条都没漏
    const statuses = win.locator("[data-testid=tool-card] .tool__status");
    await expect(statuses).toHaveCount(3, { timeout: 30_000 });
    for (const index of [0, 1, 2]) {
      await expect(statuses.nth(index)).toHaveText("已拒绝");
    }
  } finally {
    await closeScene(scene);
  }
});

test("合并卡里也能只处理一条：不够三条就退回一张一张的卡", async () => {
  const scene = await openGroupWithPendingDeletes();
  try {
    const { win } = scene;
    await win.locator("[data-testid=open-approvals]").click();
    const stack = win.locator("[data-testid=approval-stack]");
    await expect(stack).toHaveCount(1, { timeout: 20_000 });

    // 只拒第一条：另外两条还没决定
    await stack.locator("[data-testid=approval-stack-deny]").first().click();
    await expect(stack).toHaveCount(0, { timeout: 20_000 });
    // 剩下的两条不够合并门槛，退回单张卡——信息不会因为"分组变了"而消失
    await expect(win.locator("[data-testid=pending-card]")).toHaveCount(2, { timeout: 20_000 });

    // 那一条是真的被拒了
    await expect(
      win.locator("[data-testid=tool-card] .tool__status").filter({ hasText: "已拒绝" }),
    ).toHaveCount(1, { timeout: 20_000 });
  } finally {
    await closeScene(scene);
  }
});

test("已处理能按结论筛：只剩拒绝那条，筛空说人话，重置恢复全部", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-batch-filter-"));
  const gateway = await startGateway();
  const app = await launch(home);
  try {
    const base = await bridge(app);
    await configureModel(base, gateway.baseURL);
    const { win } = base;
    await reloadConfigured(win);

    // 造两条不同结论的记录：一条拒绝、一条允许一次
    await say(win, "删掉 dir-1");
    const firstCard = win.locator("[data-testid=approval-card]");
    await expect(firstCard).toBeVisible({ timeout: 20_000 });
    await expect(firstCard).toContainText("dir-1");
    await firstCard.locator("[data-testid=approval-deny]").click();
    await expect(firstCard).toHaveCount(0, { timeout: 20_000 });

    // 上一轮收尾了才发得出下一句（回合在等审批时输入框是「停止」）
    await expect(win.locator("[data-testid=send]")).toBeVisible({ timeout: 20_000 });
    await say(win, "删掉 dir-2");
    const secondCard = win.locator("[data-testid=approval-card]");
    await expect(secondCard).toContainText("dir-2", { timeout: 20_000 });
    await secondCard.locator("[data-testid=approval-once]").click();
    await expect(secondCard).toHaveCount(0, { timeout: 20_000 });

    await win.locator("[data-testid=open-approvals]").click();
    await win.locator("[data-testid=approvals-tab-history]").click();
    await expect(win.locator("[data-testid=history-item]")).toHaveCount(2, { timeout: 20_000 });

    // Bot 下拉的选项从数据里推：这里有默认 Bot + 「全部」
    const botOptions = await win.locator("[data-testid=approvals-filter-bot] option").count();
    expect(botOptions).toBeGreaterThanOrEqual(2);

    // 选「拒绝」：只剩拒绝的那条
    await win.locator("[data-testid=approvals-filter-decision]").selectOption("denied");
    const history = win.locator("[data-testid=approvals-history]");
    await expect(win.locator("[data-testid=history-item]")).toHaveCount(1);
    await expect(win.locator("[data-testid=history-status]").first()).toHaveText(/已拒绝/);
    await expect(history).toContainText("dir-1");
    await expect(history).not.toContainText("dir-2");

    await settleForShot(win);
    await win.screenshot({ path: resolve(SHOT_DIR, "approvals-batch-filters.png") });

    // 筛到空要说人话：这时候摆「还没有处理过的审批」就是在说假话
    await win.locator("[data-testid=approvals-filter-decision]").selectOption("expired");
    await expect(win.locator("[data-testid=approvals-history-filtered-empty]")).toBeVisible();
    await expect(win.locator("[data-testid=approvals-history-empty]")).toHaveCount(0);

    // 重置回到全部
    await win.locator("[data-testid=approvals-filter-reset]").click();
    await expect(win.locator("[data-testid=history-item]")).toHaveCount(2);
  } finally {
    await app.close();
    await gateway.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});