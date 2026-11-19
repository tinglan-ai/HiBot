import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
} from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 每跑一次就往 ran.log 追加一个字节，然后挂 60 秒。
 *
 * 这个字节就是本用例的证据：续跑之后文件变成 2 字节，说明命令**真的又跑了一遍**
 * （新进程、新记录），而不是有人把老任务的状态改了一下。
 * 60 秒是给"进行中"留的观察窗口，和 tasks.spec.ts 用的是同一个量级。
 */
const markerCommand = `node -e "require('node:fs').appendFileSync('ran.log','x'); setTimeout(() => {}, 60000)"`;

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

/** 工作区里 ran.log 的字节数（还没写过就是 0） */
function markerBytes(home: string): number {
  try {
    return readFileSync(join(home, "workspace", "ran.log")).length;
  } catch {
    return 0;
  }
}

async function launch(home: string, script: string) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/**
 * 硬杀宿主进程（模拟断电 / 任务管理器结束进程）。
 *
 * 为什么不用 app.close()：那是优雅退出，会走 before-quit → host.close() → jobs.stopAll()，
 * 任务被记成 killed。而"敢把长任务交给它过夜"要面对的是**没来得及收拾**的那种退出：
 * 库里那条任务停在 running，下次启动才由 interruptRunning() 标成 interrupted。
 * app.exit() 正好跳过 before-quit，是这条路径最省事的复现方式。
 */
async function hardKill(app: ElectronApplication): Promise<void> {
  const child = app.process();
  // 进程当场消失，evaluate 的返回通道也就断了：这条报错不是用例失败
  await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => undefined);
  await expect
    .poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 20_000 })
    .toBe(true);
}

test("任务续跑：宿主被强杀后任务标中断，点「再跑一次」起一条新任务并真的重跑", async () => {
  test.setTimeout(240_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-task-resume-"));
  let session = await launch(home, `tool_call:run_command:${JSON.stringify({ command: markerCommand })}`);
  try {
    // ── 第一次运行：命令真的跑起来了 ──────────────────────────
    await session.win.locator("[data-testid=composer]").fill("跑个长任务，我要去睡觉了");
    await session.win.locator("[data-testid=composer]").press("Enter");
    // run_command 5 秒才转后台，落库之后徽标才亮
    await expect(session.win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 30_000 });
    expect(markerBytes(home)).toBe(1);

    // ── 强杀：任务停在 running，界面什么都来不及说 ────────────
    await hardKill(session.app);

    // ── 重启：同一个数据目录，任务应被标成中断并给出续跑入口 ──
    session = await launch(home, "echo");
    const { win } = session;
    await win.locator("[data-testid=open-jobs]").click();
    await expect(win.locator("[data-testid=task-group-done] [data-testid=job-item]")).toHaveCount(1);
    await expect(win.locator("[data-testid=job-status]")).toHaveText(/已中断/);

    // 分档来自协议的 resumable：命令任务一律"需你确认才重跑"，后果写在按钮旁
    await expect(win.locator("[data-testid=task-resume-hint]")).toHaveText("已中断 · 需你确认才重跑");
    await expect(win.locator("[data-testid=task-resume-warning]")).toContainText(
      "可能重复上次已经做出的改动",
    );
    await expect(win.locator("[data-testid=task-resume]")).toHaveText("再跑一次");

    // 截图前关掉动画：headless 里 CSS 动画停在第一帧，看着像卡住
    await win.addStyleTag({
      content: "*,*::before,*::after{animation:none!important;transition:none!important}",
    });
    await win.screenshot({ path: ".tmp/task-resume-interrupted.png" });

    // ── 点一下续跑 ─────────────────────────────────────────────
    await win.locator("[data-testid=task-resume]").click();

    // 老任务原地变成"已重新开始（第 1 次）"，并且不再给按钮
    await expect(win.locator("[data-testid=task-resumed]")).toHaveText(/已重新开始（第 1 次）/);
    await expect(win.locator("[data-testid=task-resume]")).toHaveCount(0);

    // 新任务真的在跑：进行中分组里一条运行中的，徽标回到 1
    await expect(win.locator("[data-testid=task-group-active] [data-testid=job-item]")).toHaveCount(1);
    await expect(
      win.locator("[data-testid=task-group-active] [data-testid=job-status]"),
    ).toHaveText(/运行中/);
    await expect(win.locator("[data-testid=jobs-badge]")).toHaveText("1");

    // 详情接上了新那条：时间线有"开始"，不是老任务的残影
    await expect(win.locator("[data-testid=task-detail-timeline]")).toContainText("开始");
    await win.screenshot({ path: ".tmp/task-resume-resumed.png" });

    // 命令确实又跑了一遍：文件从 1 字节长到 2 字节
    await expect.poll(() => markerBytes(home), { timeout: 20_000 }).toBe(2);
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});
