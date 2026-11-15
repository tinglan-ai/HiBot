import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 审批通知在 headless 下可能根本发不出去（没有系统通知服务/权限）。
 * 这条用例守的是"发不出去也不能把应用带崩"：审批卡照常出现、页面照常活着。
 */
async function launch() {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-notify-"));
  const command = process.platform === "win32" ? "rmdir /s /q build" : "rm -rf build";
  const script = `tool_call:run_command:${JSON.stringify({ command })}`;
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 独立 userData：避免与其它正在跑的 Electron 实例抢同一个单实例锁
    args: [appRoot, `--user-data-dir=${join(home, "electron-profile")}`],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  return {
    app,
    command,
    async close(): Promise<void> {
      await app.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("窗口不在前台时出现审批：通知降级不影响审批卡", async () => {
  const session = await launch();
  try {
    const win = await session.app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    await win.locator("[data-testid=composer]").fill("删掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");

    // 审批卡正常出现 = hook 里的通知失败没有冒泡成渲染错误
    await expect(win.locator("[data-testid=approvals]")).toBeVisible({ timeout: 20_000 });
    // 页面还活着：能读到 DOM，不是白屏/崩溃页
    await expect(win.locator("[data-testid=open-approvals]")).toBeVisible();
  } finally {
    await session.close();
  }
});

test("窗口在后台时弹一次通知，点击打开「需要你」面板", async () => {
  const session = await launch();
  try {
    const win = await session.app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 替身 Notification：headless 里没有真实通知服务。同时把 hasFocus 压成 false，
    // 模拟"用户正在别的窗口里"。hook 的所有分支（创建、去重、点击）都会走真代码。
    await win.evaluate(() => {
      const w = window as unknown as {
        __notes: Array<{ title: string; body: string; tag: string; click: () => void }>;
        Notification: unknown;
      };
      w.__notes = [];
      class FakeNotification {
        static permission = "granted";
        private handler: (() => void) | null = null;
        constructor(title: string, options: { body?: string; tag?: string }) {
          const record = {
            title,
            body: options.body ?? "",
            tag: options.tag ?? "",
            click: () => this.handler?.(),
          };
          w.__notes.push(record);
        }
        addEventListener(_type: string, handler: () => void): void {
          this.handler = handler;
        }
        close(): void {}
      }
      w.Notification = FakeNotification;
      Object.defineProperty(document, "hasFocus", { value: () => false, configurable: true });
    });

    await win.locator("[data-testid=composer]").fill("删掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");
    await expect(win.locator("[data-testid=approvals]")).toBeVisible({ timeout: 20_000 });

    await win.waitForFunction(
      () => (window as unknown as { __notes?: unknown[] }).__notes?.length === 1,
      undefined,
      { timeout: 10_000 },
    );
    const note = await win.evaluate(
      () => (window as unknown as { __notes: Array<{ title: string; body: string; tag: string }> }).__notes[0],
    );
    expect(note?.title).toBe("HiBot 需要你");
    expect(note?.body).toContain("rmdir");
    expect(note?.tag ?? "").not.toBe("");

    // 审批事件可能因重连重放再来一次：同一个 id 不能弹第二次
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => (window as unknown as { __notes: unknown[] }).__notes.length)).toBe(1);

    // 点通知 = 聚焦窗口 + 打开「需要你」
    await win.evaluate(() => (window as unknown as { __notes: Array<{ click: () => void }> }).__notes[0]?.click());
    await expect(win.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.close();
  }
});
