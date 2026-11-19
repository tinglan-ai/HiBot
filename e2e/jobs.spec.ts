import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 删临时数据目录。
 *
 * Windows 上 Electron 退出后，杀毒/索引服务可能还占着刚写过的 SQLite 与日志文件，
 * rmSync 会 EPERM。这跟用例断言无关——把临时目录留给系统清理，
 * 不要因为收尾失败把一条已经通过的用例判红。
 */
function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* 交给系统清理 */
  }
}
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 后台任务的真机验收。
 *
 * run_command 超过 5 秒会转后台，但以前它只留下一句"已转到后台 jobId=xxx"——
 * 用户看不见它、也停不了。这条链路要证明：徽标会自己亮、任务面板能看到输出、
 * 「停止」真的能杀掉那个进程。
 */
async function openApp(script: string) {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-jobs-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 每个用例独立 user-data-dir：默认固定目录容易被上一个 Electron 实例的缓存锁住
    args: [`--user-data-dir=${join(home, "electron-user-data")}`, appRoot],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    cleanup(home);
    throw error;
  }
}

// 会先打一行输出，然后挂 60 秒：5 秒时命令被转后台，输出还留着
const longCommand = `node -e "console.log('started'); setTimeout(() => {}, 60000)"`;
const script = `tool_call:run_command:${JSON.stringify({ command: longCommand })}`;

test("长命令转后台后徽标会亮，面板能看到输出并停掉它", async () => {
  const session = await openApp(script);
  try {
    const { win } = session;
    await session.say("跑个长任务");

    // 5 秒后转后台，再等轮询把徽标点亮
    await expect(win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 30_000 });
    await expect(win.locator("[data-testid=jobs-badge]")).toHaveText("1");

    await win.locator("[data-testid=open-jobs]").click();
    const item = win.locator("[data-testid=job-item]");
    await expect(item).toHaveCount(1);
    await expect(win.locator("[data-testid=job-status]")).toHaveText(/运行中/);
    await expect(item).toContainText("node -e");

    // 看输出：命令已经打印了 started
    await win.locator("[data-testid=job-view]").first().click();
    await expect(win.locator("[data-testid=job-output]")).toContainText("started", { timeout: 20_000 });

    // 停止：真的杀进程，状态变成已停止，徽标消失
    await win.locator("[data-testid=job-stop]").first().click();
    await expect(win.locator("[data-testid=job-status]")).toHaveText(/已停止/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=jobs-badge]")).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await session.close();
  }
});
