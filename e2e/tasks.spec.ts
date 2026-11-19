import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* Windows 上退出后可能还被占用，交给系统清理 */
  }
}

/**
 * 启动一个真实 Electron 窗口。
 *
 * keepHome=true 时不清临时目录：重启后历史任务还在，就是靠同一个 HIBOT_HOME。
 */
async function launch(home: string, script: string) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 每个用例独立 user-data-dir：默认的固定目录会被上一实例的缓存锁住，
    // 连续启动时偶发 "Unable to move the cache: 拒绝访问"
    args: [`--user-data-dir=${join(home, "electron-user-data")}`, appRoot],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return {
    app,
    win,
    async say(text: string): Promise<void> {
      await win.locator("[data-testid=composer]").fill(text);
      await win.locator("[data-testid=composer]").press("Enter");
    },
  };
}

// 打一行输出然后挂 60 秒：5 秒时转后台，输出还留着，方便验"进行中→停止"
const longCommand = `node -e "console.log('started'); setTimeout(() => {}, 60000)"`;
/**
 * 打一行输出后 25 秒自己退出：用来验"完成后进入已完成分组"。
 *
 * 为什么不是 10 秒：这条用例断言的是"打开面板的瞬间还能看到它在进行中"，
 * 而从命令转后台到徽标亮起本身就要约 10 秒（5 秒转后台 + 5 秒一次的任务轮询）。
 * 10 秒的命令在这里刚好赶在断言之前跑完，用例变成靠"面板够快"才过——
 * 面板只要慢几十毫秒就翻红，而失败点看上去和被测功能毫无关系。
 * 25 秒给足了"进行中"的观察窗口，用例验的才是分组逻辑，不是面板打开速度。
 */
const finishingCommand = `node -e "console.log('done-marker'); setTimeout(() => {}, 25000)"`;

test("任务中心：长命令进行中→停止→重启后历史仍在，旧输出明确不可读", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-tasks-"));
  let first = await launch(home, `tool_call:run_command:${JSON.stringify({ command: longCommand })}`);
  try {
    await first.say("跑个长任务");

    // 任务列表来自 /v1/tasks，落库后徽标才会亮
    await expect(first.win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 30_000 });
    await expect(first.win.locator("[data-testid=jobs-badge]")).toHaveText("1");

    await first.win.locator("[data-testid=open-jobs]").click();
    const activeGroup = first.win.locator("[data-testid=task-group-active]");
    await expect(activeGroup.locator("[data-testid=job-item]")).toHaveCount(1);
    await expect(first.win.locator("[data-testid=job-status]")).toHaveText(/运行中/);
    await expect(first.win.locator("[data-testid=job-item]")).toContainText("node -e");

    // 详情：时间线 + 增量输出
    await first.win.locator("[data-testid=job-view]").first().click();
    await expect(first.win.locator("[data-testid=task-detail-timeline]")).toContainText("创建");
    await expect(first.win.locator("[data-testid=task-detail-timeline]")).toContainText("开始");
    await expect(first.win.locator("[data-testid=job-output]")).toContainText("started", { timeout: 20_000 });

    // 停止：真的杀进程，状态变已停止，徽标消失
    await first.win.locator("[data-testid=job-stop]").first().click();
    await expect(first.win.locator("[data-testid=job-status]")).toHaveText(/已停止/, { timeout: 20_000 });
    await expect(first.win.locator("[data-testid=jobs-badge]")).toHaveCount(0, { timeout: 20_000 });
    await first.app.close();

    // 用同一个数据目录重启：历史任务还在，但旧输出已经随上一个宿主消失
    first = await launch(home, "echo");
    await expect(first.win.locator("[data-testid=open-jobs]")).toBeVisible();
    await first.win.locator("[data-testid=open-jobs]").click();
    const doneGroup = first.win.locator("[data-testid=task-group-done]");
    await expect(doneGroup.locator("[data-testid=job-item]")).toHaveCount(1);
    await expect(first.win.locator("[data-testid=job-status]")).toHaveText(/已停止/);
    await first.win.locator("[data-testid=job-view]").first().click();
    await expect(first.win.locator("[data-testid=task-output-note]")).toHaveText("宿主重启前的输出不再可读");
    await expect(first.win.locator("[data-testid=job-output]")).toHaveText("");
  } finally {
    await first.app.close().catch(() => undefined);
    cleanup(home);
  }
});

test("任务中心：命令跑完后从进行中移到已完成，详情仍能看到输出", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-tasks-done-"));
  const session = await launch(home, `tool_call:run_command:${JSON.stringify({ command: finishingCommand })}`);
  try {
    const { win } = session;
    await session.say("跑一个会结束的长命令");
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 30_000 });
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=task-group-active] [data-testid=job-item]")).toHaveCount(1);

    // 10 秒后进程自己退出：轮询把状态改成已完成，并移动到已完成分组
    await expect(win.locator("[data-testid=job-status]")).toHaveText(/已完成/, { timeout: 30_000 });
    await expect(win.locator("[data-testid=task-group-done] [data-testid=job-item]")).toHaveCount(1);
    await expect(win.locator("[data-testid=task-group-active] [data-testid=job-item]")).toHaveCount(0);

    await win.locator("[data-testid=job-view]").first().click();
    await expect(win.locator("[data-testid=job-output]")).toContainText("done-marker", { timeout: 20_000 });
    await expect(win.locator("[data-testid=task-detail-timeline]")).toContainText("结束");
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});

test("任务中心：空态引导把示例命令填进输入框", async () => {
  test.setTimeout(60_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-tasks-empty-"));
  const session = await launch(home, "echo");
  try {
    const { win } = session;
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=task-empty]")).toBeVisible();
    await win.locator("[data-testid=task-empty-example]").click();
    // 面板关闭、输入框里出现可发送的示例命令（只填不发，发不发由用户决定）
    await expect(win.locator("[data-testid=jobs-panel]")).toHaveCount(0);
    await expect(win.locator("[data-testid=composer]")).toHaveValue(/npm test/);
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});
