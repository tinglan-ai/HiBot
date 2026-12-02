import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * Q6：任务产物过期清理的真进程验收。
 *
 * 这里验的不是"函数返回值"，而是三件用户能看见/会损失的事：
 * 1. 过期未保留的产物在任务详情里显示「已过期」；
 * 2. **工作区里那个真实文件还在**——产物是用户的项目文件，清理只标记录，不删磁盘；
 * 3. 进行中（running）任务的产物即使过期也不清，否则任务详情里的东西会凭空消失。
 *
 * 造过期用的是「回合结束后直接改库」：没有保留期设置项可改，而产物的
 * `expires_at` 只有 30 天这一档，测试里等不到。宿主开着 WAL + busy_timeout=5000，
 * 另一个进程短暂写入是安全的；`flushSteps` 在回合收尾时就已落账，改库不会和它抢。
 */

/**
 * 先写文件、再起一条命令：同一回合里两条 tool_call，步骤与产物一起落到这条任务名下。
 *
 * 命令必须跑够久（>5 秒才会转后台任务）。瞬间结束的命令是**内联执行**、根本不建任务行，
 * 也就没有产物可清——第一版就是 here 用 `console.log('ok')` 踩到的。
 */
const ARTIFACT_SCRIPT = [
  `tool_call:write_file:${JSON.stringify({ path: "report.md", content: "任务产物：这份文件必须活下来。\n" })}`,
  `tool_call:run_command:${JSON.stringify({ command: `node -e "console.log('artifact-ok'); setTimeout(() => {}, 12000)"` })}`,
].join("\n");

/** 长睡命令：任务停在 running，用来验「进行中不清」 */
const RUNNING_SCRIPT = [
  `tool_call:write_file:${JSON.stringify({ path: "running.md", content: "进行中任务的产物。\n" })}`,
  `tool_call:run_command:${JSON.stringify({ command: `node -e "console.log('started'); setTimeout(() => {}, 60000)"` })}`,
].join("\n");

interface Session {
  win: Page;
  base: { origin: string; token: string };
  home: string;
  close(): Promise<void>;
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

async function launch(home: string, script: string): Promise<Session> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // D2：临时 HIBOT_HOME + electronArgs(home)，绝不碰 %USERPROFILE%/.hibot
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  const base = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
  return {
    win,
    base,
    home,
    async close(): Promise<void> {
      await app.close().catch(() => undefined);
    },
  };
}

interface TaskRow {
  id: string;
  status: string;
}

interface StepsResponse {
  steps: unknown[];
  artifacts: Array<{ id: string; path: string; expiresAt: number | null; retained: boolean; deletedAt: number | null }>;
}

async function host<T>(session: Session, path: string, init?: { method?: string }): Promise<T> {
  const res = await fetch(`${session.base.origin}${path}`, {
    method: init?.method ?? "GET",
    headers: { authorization: `Bearer ${session.base.token}` },
  });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} 失败：HTTP ${res.status}`);
  // as: 用例自带期望的响应形状，断言失败要红在字段上，所以这里不引运行时校验库
  return (await res.json()) as T;
}

/** 等某条任务进入目标状态：任务状态靠后台轮询刷新，不是立刻的 */
async function waitForTask(session: Session, status: string): Promise<TaskRow> {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    const body = await host<{ tasks: TaskRow[] }>(session, "/v1/tasks?status=all");
    const hit = body.tasks.find((task) => task.status === status);
    if (hit !== undefined) return hit;
    await session.win.waitForTimeout(500);
  }
  throw new Error(`没等到状态为 ${status} 的任务`);
}

/** 把某条产物改成已过期：直接改库，这是唯一能造出 30 天前的方式 */
function expireArtifact(home: string, artifactId: string): void {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare("SELECT expires_at FROM task_artifacts WHERE id = ?").get(artifactId);
    expect(row).toBeDefined();
    db.prepare("UPDATE task_artifacts SET expires_at = 1000 WHERE id = ?").run(artifactId);
    const after = db.prepare("SELECT expires_at, deleted_at FROM task_artifacts WHERE id = ?").get(artifactId);
    expect(after).toMatchObject({ expires_at: 1000, deleted_at: null });
  } finally {
    db.close();
  }
}

/** 打开任务详情：列表里点这一条 */
async function openTaskDetail(win: Page, taskId: string): Promise<void> {
  if ((await win.locator("[data-testid=jobs-panel]").count()) === 0) {
    await win.locator("[data-testid=open-jobs]").click();
  }
  const row = win.locator(`[data-testid=job-item][data-task-id="${taskId}"]`);
  const fallback = win.locator("[data-testid=job-view]").first();
  if ((await row.count()) > 0) await row.click();
  else await fallback.click();
  await expect(win.locator("[data-testid=task-detail-timeline]")).toBeVisible({ timeout: 20_000 });
}

test("过期未保留的产物标「已过期」，磁盘文件不动；进行中任务的过期产物不清", async () => {
  test.setTimeout(240_000);
  const doneHome = mkdtempSync(join(tmpdir(), "hibot-e2e-prune-done-"));
  const runningHome = mkdtempSync(join(tmpdir(), "hibot-e2e-prune-running-"));

  const done = await launch(doneHome, ARTIFACT_SCRIPT);
  try {
    const { win } = done;
    await win.locator("[data-testid=composer]").fill("写一份报告并跑一下");
    await win.locator("[data-testid=composer]").press("Enter");

    // 标记完成：产物必须在任务名下才谈得上"该不该清"
    const task = await waitForTask(done, "done");
    const steps = await host<StepsResponse>(done, `/v1/tasks/${task.id}/steps`);
    expect(steps.artifacts).toHaveLength(1);
    const artifact = steps.artifacts[0];
    if (artifact === undefined) throw new Error("产物没落账");
    expect(artifact.deletedAt).toBeNull();
    // 产物路径就是工作区里的真实文件
    expect(existsSync(artifact.path)).toBe(true);

    // 改成已过期，触发手动清理
    expireArtifact(doneHome, artifact.id);
    const counts = await host<{ scanned: number; marked: number; skipped: number }>(
      done,
      "/v1/tasks/artifacts/prune",
      { method: "POST" },
    );
    expect(counts.marked).toBeGreaterThanOrEqual(1);

    // 记录被标掉了，但磁盘文件一个都没少
    const after = await host<StepsResponse>(done, `/v1/tasks/${task.id}/steps`);
    expect(after.artifacts[0]?.deletedAt).not.toBeNull();
    expect(existsSync(artifact.path)).toBe(true);

    // 界面：任务详情里是「已过期」，且不再算作现存产物（标题里的计数只剩 0 条）
    await openTaskDetail(win, task.id);
    const expiredRow = win.locator('[data-testid=task-artifact]').filter({ hasText: artifact.path });
    await expect(expiredRow.locator("[data-testid=artifact-expired]")).toHaveText("已过期", { timeout: 20_000 });
    await expect(win.locator("[data-testid=task-artifacts] [data-testid=artifact-retain]")).toHaveCount(0);
  } finally {
    await done.close();
  }

  // 进行中任务的过期产物：即使过期也不清
  const running = await launch(runningHome, RUNNING_SCRIPT);
  try {
    const { win } = running;
    await win.locator("[data-testid=composer]").fill("起一个长任务");
    await win.locator("[data-testid=composer]").press("Enter");
    const task = await waitForTask(running, "running");
    const steps = await host<StepsResponse>(running, `/v1/tasks/${task.id}/steps`);
    const artifact = steps.artifacts[0];
    if (artifact === undefined) throw new Error("进行中任务的产物没落账");

    expireArtifact(runningHome, artifact.id);
    await host<{ scanned: number; marked: number; skipped: number }>(running, "/v1/tasks/artifacts/prune", {
      method: "POST",
    });

    const after = await host<StepsResponse>(running, `/v1/tasks/${task.id}/steps`);
    expect(after.artifacts[0]?.deletedAt).toBeNull();

    await openTaskDetail(win, task.id);
    const runningRow = win.locator("[data-testid=task-artifact]").filter({ hasText: artifact.path });
    await expect(runningRow).toHaveCount(1, { timeout: 20_000 });
    await expect(runningRow.locator("[data-testid=artifact-expired]")).toHaveCount(0);
    await expect(runningRow.locator("[data-testid=artifact-retain]")).toBeVisible();
  } finally {
    await running.close();
    cleanup(doneHome);
    cleanup(runningHome);
  }
});