import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 懒加载面板的真机验收。
 *
 * 首屏 bundle 拆开之后，这些面板的代码在**点开那一刻**才下载。单元测试能证明
 * "它们是 React.lazy 对象"，但证明不了真窗口里点开能用——chunk 路径、CSP、
 * file:// 下的相对路径任何一处错了，都只有真 Electron 说了算。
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

async function launch(home: string) {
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

/**
 * 打开一个懒加载面板并断言它真的挂上来了。
 *
 * 不 sleep、也不加长超时：懒加载只是让"点完到出现"之间多一个 chunk 下载，
 * 而 Playwright 的 expect 本来就是轮询的。要改的是等待方式（等面板的 testid），
 * 不是把懒加载去掉。
 */
async function openPanel(win: Page, openId: string, panelId: string): Promise<void> {
  await win.locator("[data-testid=" + openId + "]").click();
  await expect(win.locator("[data-testid=" + panelId + "]")).toBeVisible({ timeout: 15_000 });
}

test("懒加载面板：设置面板能打开、能 Esc 关闭、能再开", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-lazy-settings-"));
  const session = await launch(home);
  try {
    const { win } = session;
    await openPanel(win, "open-settings", "settings-panel");
    // 面板内容真的渲染了，不只是个空壳：这个输入框来自面板自己的 JSX
    await expect(win.locator("[data-testid=settings-provider-name]")).toBeVisible({ timeout: 10_000 });

    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });

    // 关掉再开一次：chunk 已在模块表里，第二次不能再卡在占位上
    await openPanel(win, "open-settings", "settings-panel");
    await expect(win.locator("[data-testid=settings-provider-name]")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});

test("懒加载面板：审批中心能打开、能关闭", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-lazy-approvals-"));
  const session = await launch(home);
  try {
    const { win } = session;
    await openPanel(win, "open-approvals", "approvals-panel");
    await expect(win.locator("[data-testid=approvals-panel]")).toContainText("需要你");

    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=approvals-panel]")).toHaveCount(0, { timeout: 10_000 });

    await openPanel(win, "open-approvals", "approvals-panel");
    await expect(win.locator("[data-testid=approvals-panel]")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});

test("懒加载面板：任务中心能打开、能关闭", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-lazy-tasks-"));
  const session = await launch(home);
  try {
    const { win } = session;
    await openPanel(win, "open-jobs", "jobs-panel");
    // 空态引导是面板自己的内容：它在，说明 chunk 真的到了并渲染了
    await expect(win.locator("[data-testid=task-empty]")).toBeVisible({ timeout: 10_000 });

    await win.keyboard.press("Escape");
    await expect(win.locator("[data-testid=jobs-panel]")).toHaveCount(0, { timeout: 10_000 });

    await openPanel(win, "open-jobs", "jobs-panel");
    await expect(win.locator("[data-testid=task-empty]")).toBeVisible({ timeout: 10_000 });
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});

test("懒加载面板：首屏不含弹层 chunk，点开之后才出现", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-lazy-chunks-"));
  const session = await launch(home);
  try {
    const { win } = session;
    /**
     * 这个窗口真实取过的 JS 文件。
     *
     * 用 Playwright 的 request 事件而不是页面里的 performance 计时：动态 import()
     * 取回的是 ES module，Chromium 既不会为它插入 <script src> 元素，file:// 下的
     * 模块加载也不进资源计时（实测：首屏只有 HTTP 请求，chunk 一条都没有）。
     * 只有进程外的 request 事件两种都记得住。
     */
    const fetched: string[] = [];
    win.on("request", (request) => {
      const url = request.url();
      if (url.endsWith(".js")) fetched.push(url);
    });
    // 首屏那两个文件在监听挂上之前就发过了，补一次当前文档里的脚本
    const initial = await win.evaluate(() =>
      [...document.querySelectorAll("script[src]")].map((el) => el.getAttribute("src") ?? ""),
    );
    expect(initial.filter((src) => /settings-panel|approvals-panel|tasks-panel/.test(src))).toEqual([]);
    // 首屏不该有面板的 chunk：有的话说明它被打进了首屏，分割等于没做
    expect(fetched.filter((url) => /settings-panel|approvals-panel|tasks-panel/.test(url))).toEqual([]);

    await openPanel(win, "open-settings", "settings-panel");
    // chunk 是异步取回来的，请求事件可能在面板挂上之后才到
    await expect
      .poll(() => fetched.some((url) => /settings-panel/.test(url)), { timeout: 10_000 })
      .toBe(true);
  } finally {
    await session.app.close().catch(() => undefined);
    cleanup(home);
  }
});
