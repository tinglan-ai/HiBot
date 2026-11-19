import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * 垂直切片的验收（docs-internal/40-规划/02 §5.2）：
 * 输入框 → RPC → 流式事件 → 屏幕上出现文字，中间不跳过任何一层。
 *
 * 每个测试用独立的数据目录，避免相互污染（否则第二次跑就不是空状态了）。
 */
test("发一条消息，收到流式回复", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-"));

  // 某些环境会设置 ELECTRON_RUN_AS_NODE=1，那会让 electron.exe 退化成纯 Node，
  // 永远起不了窗口。必须显式清掉（真实用户机器上也可能被 CI 或工具链污染）。
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    // HIBOT_MOCK_SCRIPT=echo：这两条用例验证的是消息链路，不涉及模型配置。
    // 不设它宿主会如实报"还没配置模型"（那是另一个功能）。
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    // 1) 宿主连上
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 2) 空状态可见
    await expect(win.locator(".empty__title")).toBeVisible();

    // 3) 发一条消息
    const composer = win.locator("[data-testid=composer]");
    await composer.fill("你好，测试一下");
    await composer.press("Enter");

    // 4) 用户消息立刻出现
    await expect(win.locator("[data-testid=user-text]").first()).toHaveText("你好，测试一下");

    // 5) 助手回复出现（mock provider 会回显用户输入）
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("你好，测试一下", {
      timeout: 20_000,
    });

    // 6) 推理过程也渲染出来了（reasoning 片段）
    await expect(win.locator(".msg__reasoning").first()).toBeVisible();

    // 7) 流式结束后光标消失
    await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await app.close();
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
  }
});

test("重启后历史消息还在（持久化验证）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const launch = () =>
    electron.launch({ args: electronArgs(home), env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" } });

  try {
    const first = await launch();
    const win1 = await first.firstWindow();
    await win1.waitForLoadState("domcontentloaded");
    await expect(win1.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await win1.locator("[data-testid=composer]").fill("这条要活过重启");
    await win1.locator("[data-testid=composer]").press("Enter");
    await expect(win1.locator("[data-testid=bot-text]").first()).toContainText("活过重启", {
      timeout: 20_000,
    });
    await first.close();

    // 重启：同一个数据目录
    const second = await launch();
    const win2 = await second.firstWindow();
    await win2.waitForLoadState("domcontentloaded");
    await expect(win2.locator("[data-testid=user-text]").first()).toHaveText("这条要活过重启", {
      timeout: 20_000,
    });
    await second.close();
  } finally {
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
  }
});
