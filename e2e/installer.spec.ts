import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { appRoot } from "./launch.js";

/**
 * 安装器的真机验收：从"点安装"到"文件真的在目标目录里"。
 *
 * 前面的欢迎屏长什么样是设计问题，这里验的是工程问题：
 * 复制有没有真的发生、进度有没有推上来、完成态有没有出现。
 *
 * 用 HIBOT_INSTALLER_NO_SYSTEM=1 跳过快捷方式与注册表：E2E 每跑一次都往
 * 用户桌面和注册表写东西的话，这台机器跑十次就脏了。
 */
test("安装器：填一个空目录，点安装，文件落盘且界面走到完成态", async () => {
  test.setTimeout(240_000);

  const home = mkdtempSync(join(tmpdir(), "hibot-installer-e2e-"));
  const target = join(home, "installed");

  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: [appRoot, "--install-mode", `--user-data-dir=${join(home, "user-data")}`],
    env: { ...env, HIBOT_HOME: home, HIBOT_INSTALLER_NO_SYSTEM: "1" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    // 1) 欢迎屏：路径默认值来自宿主，不是渲染器自己编的
    const pathInput = win.locator("[data-testid=installer-path]");
    await expect(pathInput).toBeVisible({ timeout: 30_000 });
    await expect(win.locator("[data-testid=installer-current-version]")).toContainText("0.1.0");

    // 2) 换到临时目录并开始安装
    await pathInput.fill(target);
    await win.locator("[data-testid=installer-start]").click();

    // 3) 完成态：复制几百 MB 要几十秒，给足时间
    await expect(win.locator("[data-testid=installer-launch]")).toBeVisible({ timeout: 180_000 });

    // 4) 关键断言：不是"界面说装好了"，是文件真的在
    expect(existsSync(join(target, "HiBot.exe"))).toBe(true);
    expect(existsSync(join(target, "resources", "app.asar"))).toBe(true);

    // 5) 装出来的那个 exe 真的能启动、连上宿主、聊完一句。
    //    这一步才是"能不能交给同事"：前四条全绿而装出来的程序白屏，是很常见的一种。
    //    由安装器复制出来的目录是完整的打包产物，所以它验的就是用户双击的那份。
    await app.close().catch(() => undefined);
    const dataHome = join(home, "data");
    const installed = await electron.launch({
      executablePath: join(target, "HiBot.exe"),
      args: [
        "--user-data-dir=" + join(home, "installed-user-data"),
      ],
      env: {
        ...env,
        HIBOT_HEADLESS: "1",
        HIBOT_HOME: dataHome,
        HIBOT_INSTALLER_NO_SYSTEM: "1",
        HIBOT_MOCK_SCRIPT: "echo",
      },
    });
    try {
      const installedWin = await installed.firstWindow();
      await installedWin.waitForLoadState("domcontentloaded");
      await expect(installedWin.locator(".pill")).toHaveText(/已连接/, { timeout: 60_000 });
      const composer = installedWin.locator("[data-testid=composer]");
      await composer.fill("装好之后说一句话");
      await composer.press("Enter");
      await expect(installedWin.locator("[data-testid=bot-text]").first()).toContainText(
        "装好之后说一句话",
        { timeout: 40_000 },
      );
    } finally {
      await installed.close();
    }
  } finally {
    // 两条路径上可能已经关过：close 再来一次会抛，而临时目录清理不能因此跳过
    await app.close().catch(() => undefined);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上刚退出的进程可能还占着句柄：临时目录残留不该让用例失败
    }
  }
});
