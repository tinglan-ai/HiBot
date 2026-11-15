import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/** 递归删除：能触发审批（不可记住），也真能执行——"批准后确实删了"才说得清 */
const RECURSIVE_DELETE = process.platform === "win32" ? "rmdir /s /q build" : "rm -rf build";
const script = `tool_call:run_command:${JSON.stringify({ command: RECURSIVE_DELETE })}`;

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 收尾失败不该把已通过的用例判红 */
  }
}

/**
 * 起一台真 Electron。
 *
 * 第二段必须换 echo 脚本：mock 的 tool_call 脚本是"每轮都发起同一个调用"，
 * 续跑时模型会再要一遍同样的删除——那是脚本的脾气，不是产品的行为。
 * 真实模型拿到工具结果会继续往下说，所以续跑用 echo 更接近真实。
 */
async function launch(home: string, mockScript: string = script) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: mockScript },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  return { app, win };
}

/**
 * 审批挂起与恢复的真机验收（HIB-064）。
 *
 * 单测用两个 app 共享一个内存库来模拟重启；这里是真的把 Electron 进程关掉再打开——
 * 内存里的等待者、取消器、定时器全部消失，只有库里的断点还在。
 * 这正是"用户晚上关掉电脑、第二天点允许"那一天要走的路。
 */
test("宿主重启后审批仍可处理：标记为已挂起，批准后从断点续跑并真的执行", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-resume-"));
  const buildDir = join(home, "workspace", "build");
  const marker = join(buildDir, "keep.txt");
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(marker, "删掉它之前必须有人点头");

  try {
    {
      const { app, win } = await launch(home);
      await win.locator("[data-testid=composer]").fill("删掉 build 目录");
      await win.locator("[data-testid=composer]").press("Enter");
      // 卡片出现就够：不点它，直接关掉整个进程
      await expect(win.locator("[data-testid=approval-card]")).toBeVisible({ timeout: 20_000 });
      // 让断点先落库（它在 await 之前写，卡片可见时肯定已经写了）
      await app.close();
    }

    // 文件还在：没人批准过，就不该有任何东西被动过
    expect(existsSync(marker)).toBe(true);

    {
      const { app, win } = await launch(home, "echo");
      // 「需要你」上还挂着这件事——重启不等于用户的事被忘掉
      await win.locator("[data-testid=open-approvals]").click();
      const item = win.locator("[data-testid=pending-item]").first();
      await expect(item).toBeVisible({ timeout: 20_000 });
      await expect(item).toContainText("递归删除");
      // 必须说清它停住了：不然用户以为还在后台跑
      await expect(item.locator("[data-testid=pending-suspended]")).toBeVisible();

      await item.locator("[data-testid=pending-once]").click();

      // 续跑真的执行了：目录被删掉，而不是只把卡片换成一个"已允许"
      await expect.poll(() => existsSync(marker), { timeout: 30_000 }).toBe(false);
      expect(existsSync(buildDir)).toBe(false);

      // 工具卡落到完成，回合收尾（没有常驻的"正在输入"光标）
      await expect(win.locator("[data-testid=tool-card]").first().locator(".tool__status")).toHaveText("完成", {
        timeout: 30_000,
      });
      await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
