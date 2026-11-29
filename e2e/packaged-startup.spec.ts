import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { appRoot } from "./launch.js";

/**
 * 打包产物验收：`dist/win-unpacked/HiBot.exe` 能不能真的启动、连上宿主、聊完一句。
 *
 * 为什么要单独一条：开发期跑的是 electron-vite 的产物（apps/desktop 根目录），
 * 而打包后主进程跑在 `resources/app.asar` 里——`app.getAppPath()`、preload 路径、
 * 渲染器路径三者只要有一处按开发期的层级写，用户装完双击就是白屏。
 * 这类问题在开发模式里永远复现不出来，只能对着产物验。
 *
 * 没有产物时跳过：它依赖一次真实的 `pnpm package:win`（几分钟），不该进每次提交的必跑清单。
 */
const EXE = resolve(appRoot, "dist/win-unpacked/HiBot.exe");

test("打包出来的 exe 能启动、连上宿主、跑完一轮对话", async () => {
  test.skip(!existsSync(EXE), "没有 dist/win-unpacked：先在 apps/desktop 跑一次 pnpm package:win");
  const home = mkdtempSync(join(tmpdir(), "hibot-packaged-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${join(home, "electron-user-data")}`],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_INSTALLER_NO_SYSTEM: "1", HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    // 连上宿主 = preload 与渲染器都在 asar 里被正确加载了（白屏在这一步就露馅）
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 40_000 });
    const composer = win.locator("[data-testid=composer]");
    await composer.fill("打包产物里说一句话");
    await composer.press("Enter");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("打包产物里说一句话", {
      timeout: 40_000,
    });
  } finally {
    await app.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败 */
    }
  }
});
