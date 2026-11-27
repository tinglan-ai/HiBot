import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { appRoot, electronArgs } from "./launch.js";

/**
 * 审批卡上的发起人（缺口 9 的最后一环）＋ 协议注册的可自动化验证。
 *
 * 1) 单聊已经验过"卡片写着由哪只 Bot 发起"。群聊才是真正需要它的时候：同一个会话里两只 Bot
 *    各自挂起一张待审批，"是谁想删"比"要删什么"更先要认人。要证明的是——两张卡各自署着
 *    自己的发起人，而且**卡片弹出来的那一刻就有名字**（不是重开会话、打开审批中心之后才补上）。
 *
 * 2) --print-protocol 的验收也放在这里：这条支线只分到一个 E2E 文件，而它必须跑在
 *    已经构建过的应用上（单测不该依赖 out/ 产物）。打印结果真正要落去 e2e/deep-link.spec.ts，
 *    那不在本支线可改的文件范围里。
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 截图落在 .tmp/（gitignored）：两张卡各自的署名能直接看图核对 */
const SHOT_DIR = resolve(__dirname, "../.tmp");

const requireDesktop = createRequire(join(appRoot, "package.json"));

/** SSE 帧：一个 delta 加收尾原因。宿主只认这几行，和真网关同一形状。 */
const frame = (delta: Record<string, unknown>, finish: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
  "data: [DONE]\n\n";

interface RequestContent {
  /** 这次说话的是哪只 Bot（系统提示第一句「你叫「X」。」） */
  name: string;
  /** 请求里已经有 tool 结果 = 用户决定过了，这一轮该收尾 */
  decided: boolean;
}

/**
 * 从请求体里读出"谁在说话、是不是已经拿到工具结果"。
 *
 * 靠 Bot 名字给每只 Bot 发**不同路径**的删除请求：于是卡上的名字和卡上的路径必须成对，
 * 署名一旦张冠李戴，断言立刻响（光比"两张卡名字不同"是能蒙对的）。
 */
function readRequest(body: string): RequestContent {
  try {
    const parsed = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> };
    const messages = parsed.messages ?? [];
    const system = messages.find((message) => message.role === "system");
    const text = typeof system?.content === "string" ? system.content : "";
    return {
      name: /你叫「(.+?)」/.exec(text)?.[1] ?? "未知",
      decided: messages.some((message) => message.role === "tool"),
    };
  } catch {
    // 读不出来当成新回合：至少让它拿到一次工具调用，失败信息才看得见
    return { name: "未知", decided: false };
  }
}

/**
 * 假网关：每只 Bot 各要一次 delete_path，路径里带着它自己的名字。
 *
 * 为什么不用内置的 HIBOT_MOCK_SCRIPT：它一次只回一个 tool_call，而这里要的是
 * "两只 Bot 同时各挂一张待审批"，且两张卡的目标必须能分辨出是谁提的。
 */
async function startGateway(): Promise<{ baseURL: string; close: () => Promise<void> }> {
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
      const { name, decided } = readRequest(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (decided) {
        res.end(frame({ content: "操作处理完成。" }, "stop"));
        return;
      }
      res.end(
        frame(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${name}`,
                type: "function",
                function: { name: "delete_path", arguments: JSON.stringify({ path: `dir-${name}` }) },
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
  // 某些环境会设 ELECTRON_RUN_AS_NODE=1，那会让 electron.exe 退化成纯 Node，永远起不了窗口
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 故意不设 HIBOT_MOCK_SCRIPT：走的是"用户自己配网关"这条真实路径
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
 * 渲染器是在挂载时读"模型配了没有"的：只改接口不重新加载，启动向导会留着并盖住对话区，
 * 点卡片时才发现点不着（Playwright 报 "onboarding intercepts pointer events"）。
 */
async function reloadConfigured(win: Page): Promise<void> {
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
}

async function say(win: Page, text: string): Promise<void> {
  await win.locator("[data-testid=composer]").fill(text);
  await win.locator("[data-testid=composer]").press("Enter");
}

interface Scene {
  app: ElectronApplication;
  gateway: { close: () => Promise<void> };
  home: string;
  win: Page;
}

/**
 * 造出"两只 Bot 同时各挂一张待审批"的现场。
 *
 * 必须用群聊：宿主的单聊是**一条一条**等审批的（回合在等决定时不会往下走），
 * 同一时刻只会有一张卡；群聊按并发池跑，两只 Bot 才会同时挂起。
 */
async function openTwoBotGroup(): Promise<Scene> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-author-"));
  const gateway = await startGateway();
  const app = await launch(home);
  try {
    const base = await bridge(app);
    const saved = await api(base).put("/v1/settings/model", {
      baseURL: gateway.baseURL,
      model: "test-model",
      apiKey: "sk-e2edummykeydonotuse0123456789012345",
    });
    expect(saved.status).toBe(200);

    const zhou = await createAgent(base, "小周");
    const primary = await primaryAgent(base);
    const created = await api(base).post("/v1/sessions", {
      agentId: primary,
      title: "谁想删",
      participantIds: [zhou],
    });
    expect(created.status).toBe(201);

    const { win } = base;
    // 群是用接口建的：重新加载一次，界面才会按宿主的"最近会话"落到这个群上
    await reloadConfigured(win);
    await expect(win.locator("[data-testid=group-badge]")).toContainText("2", { timeout: 20_000 });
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

async function closeScene(scene: Scene): Promise<void> {
  await scene.app.close();
  await scene.gateway.close();
  rmSync(scene.home, { recursive: true, force: true });
}

test("群聊里两只 Bot 各弹一张审批卡：署名各是发起的那一只，弹出时就有名字", async () => {
  const scene = await openTwoBotGroup();
  try {
    const { win } = scene;
    await say(win, "你俩各自删掉那个目录");

    const cards = win.locator("[data-testid=approval-card]");
    // 两张同时挂着：这是群聊最需要"署名"的时刻
    await expect(cards).toHaveCount(2, { timeout: 30_000 });

    // 直接从卡片上读署名与目标路径。没有重开会话、没有打开审批中心——
    // 读到名字就说明事件帧里带的发起人已经到位（不是靠刷新列表补上的）
    const rows = await cards.evaluateAll((nodes) =>
      nodes.map((node) => ({
        author: node.querySelector("[data-testid=approval-author]")?.textContent ?? "",
        target: node.querySelector("[data-testid=approval-target]")?.textContent ?? "",
      })),
    );
    expect(rows).toHaveLength(2);

    const pairs = rows.map((row) => ({
      author: /由「(.+?)」发起/.exec(row.author)?.[1] ?? "",
      target: row.target,
    }));
    // 假网关按 Bot 名字发路径：名字与路径必须成对，署名张冠李戴时这里先响
    for (const pair of pairs) expect(pair.target).toContain(pair.author);
    // 顺序不作要求：两只 Bot 谁先挂起取决于并发池，按集合比对
    expect(pairs.map((pair) => pair.author).toSorted()).toEqual(["HiBot", "小周"].toSorted());

    // 截图前关掉动画：无头 Electron 里 CSS 动画停在第一帧，截出来会是"卡片根本不存在"
    await win.addStyleTag({
      content: "*,*::before,*::after{animation:none !important;transition:none !important}",
    });
    await win.screenshot({ path: resolve(SHOT_DIR, "approval-author-group.png") });

    // 逐张拒绝：每张卡各自带着自己的 id 走完，第二张不会因为"上一张处理过"而换人
    await cards.nth(0).locator("[data-testid=approval-deny]").click();
    await expect(cards).toHaveCount(1, { timeout: 20_000 });
    await expect(cards.nth(0).locator("[data-testid=approval-author]")).toHaveText(/由「(HiBot|小周)」发起/);
    await cards.nth(0).locator("[data-testid=approval-deny]").click();
    await expect(cards).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await closeScene(scene);
  }
});

interface RegistrationPlan {
  kind?: string;
  protocol?: string;
  executable?: string;
  args?: string[];
}

/** stdout 里只该有一行注册计划；杂音（终端/告警）用"能解析且带 kind"这条挡掉 */
function parsePlan(stdout: string): RegistrationPlan | null {
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(text) as RegistrationPlan;
      if (parsed.kind === "protocol-registration") return parsed;
    } catch {
      // 不是 JSON 的行跳过
    }
  }
  return null;
}

test("协议注册：--print-protocol 打印出会注册成什么命令，且不写注册表", () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-protocol-"));
  try {
    const electronBinary = requireDesktop("electron") as string;
    const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
    // 直接起 electron 二进制，不用 Playwright 的 launch：这个开关打印完就退出，
    // 没有窗口可等，launch 会一直等 firstWindow 直到超时
    const result = spawnSync(
      electronBinary,
      [appRoot, "--print-protocol", `--user-data-dir=${join(home, "electron-user-data")}`],
      { encoding: "utf8", env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home }, timeout: 60_000 },
    );
    if (result.status !== 0) {
      throw new Error(`--print-protocol 退出码 ${String(result.status)}：${result.stderr}`);
    }

    const plan = parsePlan(result.stdout);
    if (plan === null) throw new Error(`--print-protocol 没打印注册计划：${result.stdout}`);

    // 协议名、可执行文件、参数三件事都得对：缺一项系统就唤不起本应用
    expect(plan.protocol).toBe("hibot");
    expect(resolve(plan.executable ?? "").toLowerCase()).toBe(resolve(electronBinary).toLowerCase());
    // 开发版必须带上入口参数，否则系统只会启动一个裸的 electron.exe
    expect(plan.args).toHaveLength(1);
    expect(resolve(plan.args?.[0] ?? "").toLowerCase()).toBe(resolve(appRoot).toLowerCase());

    // 注意：这条用例证明的是"打出来的命令对"，**不证明注册表真的被写了**。
    // 真实注册仍然只有手动路径，步骤见 docs-internal/30-工程/04-构建打包与发布.md
  } finally {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
