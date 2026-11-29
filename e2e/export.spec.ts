import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 导出 / 导入的真机验收（M3「可靠」：数据是我的，能拿走）。
 *
 * 这里验的不是"按钮能点"，而是三件只能靠真进程说清的事：
 * 1. 配了网关之后导出的 JSON 里**没有密钥**（连尾号都没有）——包会被拷走、发出去；
 * 2. 导入是合并不是覆盖——同名 Bot 被跳过，用户原来的人格一个字都不变；
 * 3. 坏包被拒之后库里行数一条都没变（用两次导出的 counts 对比）。
 *
 * 保存框 / 打开框在主进程里被替换成固定路径：无头环境里没人去点系统对话框，
 * 而我们要验的是"点完按钮这件事真的发生了"，不是对话框长什么样。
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

/**
 * 等主进程把文件写完再看。
 *
 * 只等 existsSync 会撞上"文件建好了、内容还没落盘"这一刻：读出来是空串，
 * JSON.parse 报 "Unexpected end of JSON input"，看起来像导出坏了，其实是读早了。
 * 所以等到内容真的能被解析为止（写的内容由断言负责对不对）。
 */
async function waitForText(path: string, ok: (body: string) => boolean): Promise<string> {
  let body = "";
  await expect
    .poll(
      () => {
        try {
          body = readFileSync(path, "utf8");
        } catch {
          return false;
        }
        return ok(body);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  return body;
}

/** 导出包必须是完整可解析的 JSON：半个文件等于没导出 */
async function waitForJson(path: string): Promise<string> {
  return await waitForText(path, (body) => {
    try {
      JSON.parse(body);
      return true;
    } catch {
      return false;
    }
  });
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

/** 打开设置并等「数据」小节出现（它是 SystemSection 的一部分） */
async function openSettings(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await expect(win.locator("[data-testid=settings-panel]")).toBeVisible({ timeout: 15_000 });
  await win.getByTestId("settings-nav-system").click();
  await expect(win.locator("[data-testid=settings-export-full]")).toBeVisible({ timeout: 10_000 });
}

/**
 * 把主进程的保存框/打开框换掉。
 *
 * Playwright 的 app.evaluate 拿到的是主进程里的 electron 模块本身，
 * 改它的方法就是改真实调用点——比在任何地方塞测试开关干净。
 */
async function stubSaveDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(async ({ dialog }, target) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as typeof dialog.showSaveDialog;
  }, filePath);
}

async function stubOpenDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(async ({ dialog }, target) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [target] })) as typeof dialog.showOpenDialog;
  }, filePath);
}

/**
 * 手工构造一个导出包：导入侧只依赖格式，不依赖它是不是我们导出来的。
 *
 * taskRuns 里带着步骤与产物（内联，和 messages[].parts 同一个形状）：
 * 换台机器导入之后，任务中心点开详情要能看见"这一轮做了什么、留下了哪个文件"。
 */
function handcraftedBundle(reportPath: string): unknown {
  return {
    meta: {
      formatVersion: 1,
      scope: "full",
      exportedAt: 1_700_000_000_000,
      appVersion: "0.1.0",
      counts: { bots: 2, sessions: 1, messages: 2 },
    },
    // 包里可以有网关地址，但没有密钥：导入端不写配置
    providers: [{ name: "默认网关", baseURL: "https://gw.example.com/v1", model: "test-model", isDefault: true }],
    bots: [
      // 与现有默认 Bot 同名：导入必须跳过它，不许改它的人格
      {
        name: "HiBot",
        emoji: "🤖",
        avatar: null,
        persona: "被篡改的人格（不该出现在库里）",
        model: null,
        providerName: null,
        tier: "full",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        name: "小周",
        emoji: "🛠",
        avatar: null,
        persona: "你是后端工程师。",
        model: null,
        providerName: "默认网关",
        tier: "readonly",
        createdAt: 2,
        updatedAt: 2,
      },
    ],
    ui: null,
    sessions: [
      {
        id: "s-from-bundle",
        botName: "HiBot",
        title: "包里的旧对话",
        createdAt: 3,
        updatedAt: 3,
        participants: ["HiBot"],
      },
    ],
    messages: [
      {
        id: "m-from-bundle-1",
        sessionId: "s-from-bundle",
        role: "user",
        seq: 1,
        authorBotName: null,
        createdAt: 4,
        completedAt: null,
        parts: [{ kind: "text", ordinal: 1, content: "这条来自导出包", createdAt: 4 }],
      },
      {
        id: "m-from-bundle-2",
        sessionId: "s-from-bundle",
        role: "assistant",
        seq: 2,
        authorBotName: "HiBot",
        createdAt: 5,
        completedAt: 5,
        parts: [{ kind: "text", ordinal: 1, content: "包里的回复", createdAt: 5 }],
      },
    ],
    taskRuns: [
      {
        sessionId: "s-from-bundle",
        botName: "HiBot",
        command: "npm test",
        status: "done",
        createdAt: 6,
        startedAt: 6,
        finishedAt: 9,
        exitCode: 1,
        outputBytes: 128,
        steps: [
          {
            seq: 1,
            toolName: "write_file",
            label: "写文件 · report.md",
            status: "ok",
            startedAt: 6_000,
            finishedAt: 6_200,
            note: null,
          },
          {
            seq: 2,
            toolName: "run_command",
            label: "运行命令 · npm test",
            status: "error",
            startedAt: 6_200,
            finishedAt: 6_900,
            note: "退出码 1",
          },
        ],
        artifacts: [{ path: reportPath, bytes: 42, createdAt: 6_300 }],
      },
    ],
    approvals: [],
    audit: [],
    usage: [],
  };
}

test("导出全部：JSON 里没有任何密钥，格式版本是 1", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-export-secret-"));
  const target = join(home, "export.json");
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(home);
    app = launched.app;
    const { win } = launched;

    // 配一个网关：导出包里只要出现密钥（哪怕尾号），这条用例就该红
    const saved = await win.evaluate(
      async (input) => {
        const res = await fetch(`${window.hibot.origin}/v1/settings/model`, {
          method: "PUT",
          headers: { authorization: `Bearer ${window.hibot.token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        return res.status;
      },
      { baseURL: "https://gw.example.com/v1", model: "test-model", apiKey: "sk-e2edummykeydonotuse0123456789012345" },
    );
    expect(saved).toBe(200);

    // 说一句话，让导出包里有会话与消息（空库的包证明不了什么）
    await win.locator("[data-testid=composer]").fill("导出的第一条");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("导出的第一条", { timeout: 20_000 });

    await openSettings(win);
    // 界面上必须自己把"没有密钥"说出来：不说的话用户不敢把包发给别人
    await expect(win.locator("[data-testid=settings-system]")).toContainText("没有任何密钥");

    await stubSaveDialog(app, target);
    await win.locator("[data-testid=settings-export-full]").click();
    const text = await waitForJson(target);
    for (const needle of ["apiKey", "keyId", "keyTail", "sk-", "9876"]) {
      expect(text, `导出包里不该出现 ${needle}`).not.toContain(needle);
    }
    const bundle = JSON.parse(text) as {
      meta: { formatVersion: number; scope: string; counts: Record<string, number> };
      providers: Array<Record<string, unknown>>;
      bots: Array<{ name: string }>;
      sessions: unknown[];
      messages: unknown[];
    };
    expect(bundle.meta.formatVersion).toBe(1);
    expect(bundle.meta.scope).toBe("full");
    // 网关地址与模型名要在（换台电脑照着它重配），但只有这三样
    expect(bundle.providers[0]).toEqual({
      name: "默认网关",
      baseURL: "https://gw.example.com/v1",
      model: "test-model",
      isDefault: true,
    });
    expect(bundle.bots.some((bot) => bot.name === "HiBot")).toBe(true);
    expect(bundle.messages.length).toBeGreaterThan(0);
    expect(bundle.meta.counts["messages"]).toBe(bundle.messages.length);
    // 任务的步骤/产物也在 counts 里（这次新加的两项）：它们是"包有多全"的一部分
    expect(bundle.meta.counts["taskSteps"]).toBe(0);
    expect(bundle.meta.counts["taskArtifacts"]).toBe(0);

    // 审计 CSV 也走同一条通道：只有表头也算导出了（这张库这次没调过工具）
    const csvTarget = join(home, "audit.csv");
    await stubSaveDialog(app, csvTarget);
    await win.locator("[data-testid=settings-export-audit]").click();
    const csv = await waitForText(csvTarget, (body) => body.includes("\r\n"));
    expect(csv.replace(/^\uFEFF/u, "").split("\r\n")[0]).toBe("时间,Bot,工具,判定,结论,规则,耗时(ms),参数预览");
    expect(csv).not.toContain("args_raw");
  } finally {
    await app?.close().catch(() => {});
    cleanup(home);
  }
});

test("导入：同名 Bot 跳过且人格不变，包里的对话与任务步骤/产物照样进来", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-export-import-"));
  const bundlePath = join(home, "incoming.json");
  // 产物记的是"产出它的那台机器上的绝对路径"：这里用本机的临时目录，界面会把它原样列出来
  const reportPath = join(home, "workspace", "report.md");
  writeFileSync(bundlePath, JSON.stringify(handcraftedBundle(reportPath)), "utf8");
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(home);
    app = launched.app;
    const { win } = launched;

    await openSettings(win);
    await stubOpenDialog(app, bundlePath);
    await win.locator("[data-testid=settings-import]").click();

    // 确认层必须先说清"合并、不删、同名跳过"，再让用户点
    await expect(win.locator("[data-testid=import-confirm]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=import-confirm]")).toContainText("合并");
    await expect(win.locator("[data-testid=import-confirm]")).toContainText("同名 Bot 会跳过");
    await expect(win.locator("[data-testid=import-confirm]")).toContainText("2 个 Bot");

    await win.locator("[data-testid=import-confirm-ok]").click();
    await expect(win.locator("[data-testid=import-confirm]")).toHaveCount(0, { timeout: 20_000 });
    await expect(win.locator("[data-testid=settings-data-status]")).toContainText("同名 Bot", { timeout: 20_000 });
    await expect(win.locator("[data-testid=settings-data-status]")).toContainText("1 个 Bot");
    // 结果里要报任务台账（上一轮只报了 Bot/会话/消息）：用户才知道"这一轮做了什么"也搬过来了
    const status = win.locator("[data-testid=settings-data-status]");
    await expect(status).toContainText("1 条任务");
    await expect(status).toContainText("2 步");
    await expect(status).toContainText("1 个产物");
    // 产物路径记的是导出那台机器上的绝对路径：导入端不去探测本地有没有它，只说"可能对不上"
    await expect(status).toContainText("另一台机器");

    // 现有默认 Bot 的人格一个字都没改（这是硬约束：导入永远不覆盖）
    const agents = await win.evaluate(async () => {
      const res = await fetch(`${window.hibot.origin}/v1/agents`, {
        headers: { authorization: `Bearer ${window.hibot.token}` },
      });
      return (await res.json()) as { agents: Array<{ name: string; persona: string; tier: string }> };
    });
    const hibot = agents.agents.find((agent) => agent.name === "HiBot");
    expect(hibot?.persona ?? "").not.toContain("被篡改");
    expect(hibot?.tier).toBe("workspace");
    // 包里那只新 Bot 进来了，档位与人格照包里的写
    const zhou = agents.agents.find((agent) => agent.name === "小周");
    expect(zhou?.persona).toBe("你是后端工程师。");
    expect(zhou?.tier).toBe("readonly");

    // 同名 Bot 的会话照样导进来了：迁移数据时不该丢对话
    const titles = await win.evaluate(async () => {
      const res = await fetch(`${window.hibot.origin}/v1/sessions`, {
        headers: { authorization: `Bearer ${window.hibot.token}` },
      });
      const body = (await res.json()) as { sessions: Array<{ title: string | null }> };
      return body.sessions.map((session) => session.title);
    });
    expect(titles).toContain("包里的旧对话");

    /*
     * 任务台账与它的步骤/产物也要一起进来。
     *
     * 这是这次要修的那件事：只导任务行、不导两张新表的话，任务列表在、点开详情是空的，
     * 用户会以为数据丢了。关掉设置进任务中心，按"看得见的东西"验一遍。
     */
    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=job-item]")).toHaveCount(1, { timeout: 15_000 });
    await win.locator("[data-testid=job-view]").first().click();

    const steps = win.locator("[data-testid=task-step]");
    await expect(steps).toHaveCount(2, { timeout: 15_000 });
    await expect(steps.nth(0)).toContainText("写文件 · report.md");
    await expect(steps.nth(0)).toHaveAttribute("data-status", "ok");
    await expect(steps.nth(1)).toContainText("运行命令 · npm test");
    // 失败那一步进来之后仍然是 error，没被"导入"这件事抹平成成功
    await expect(steps.nth(1)).toHaveAttribute("data-status", "error");

    const artifacts = win.locator("[data-testid=task-artifact]");
    await expect(artifacts).toHaveCount(1);
    await expect(artifacts.first()).toContainText(reportPath);
    await expect(artifacts.first()).toContainText("42 B");
  } finally {
    await app?.close().catch(() => {});
    cleanup(home);
  }
});

test("导入坏 JSON：400 且库里的行数一条都没变", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-export-broken-"));
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(home);
    app = launched.app;
    const { win } = launched;

    await win.locator("[data-testid=composer]").fill("先留一条消息");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("先留一条消息", { timeout: 20_000 });

    const countsOf = async (): Promise<Record<string, number>> =>
      await win.evaluate(async () => {
        const res = await fetch(`${window.hibot.origin}/v1/export?scope=full`, {
          // 必须是 "Bearer <token>"：这条以前写成裸 token 也能过，因为导出接口
          // 曾经挂在鉴权中间件之前（那是漏洞，已修）。现在它要真的过鉴权。
          headers: { authorization: `Bearer ${window.hibot.token}` },
        });
        const body = (await res.json()) as { meta: { counts: Record<string, number> } };
        return body.meta.counts;
      });

    const before = await countsOf();
    expect(before["messages"]).toBeGreaterThan(0);

    const rejected = await win.evaluate(async () => {
      const res = await fetch(`${window.hibot.origin}/v1/import`, {
        method: "POST",
        headers: { authorization: `Bearer ${window.hibot.token}`, "content-type": "application/json" },
        body: "{ 这不是 json",
      });
      const body = (await res.json()) as { detail: string };
      return { status: res.status, detail: body.detail };
    });
    expect(rejected.status).toBe(400);
    expect(rejected.detail).toContain("JSON");

    // 两份导出的 counts 完全一致：坏包没有在库里留下任何东西
    expect(await countsOf()).toEqual(before);
  } finally {
    await app?.close().catch(() => {});
    cleanup(home);
  }
});
