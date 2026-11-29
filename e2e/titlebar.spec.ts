import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

test("Windows WCO：CSS 安全区与 Electron 几何一致，顶栏操作可点击", async () => {
  test.skip(process.platform !== "win32", "Windows 自绘标题栏");
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-titlebar-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_INSTALLER_NO_SYSTEM: "1", HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    const browserWindow = await app.browserWindow(win);
    await browserWindow.evaluate((window) => {
      window.setContentSize(720, 700);
      window.showInactive();
    });

    for (const zoom of [1, 1.25, 1.5]) {
      await browserWindow.evaluate((window, factor) => window.webContents.setZoomFactor(factor), zoom);
      await expect.poll(() => win.evaluate((factor) => Math.abs(innerWidth - 720 / factor), zoom)).toBeLessThan(2);
      const geometry = await win.evaluate(() => {
        const overlay = (navigator as Navigator & {
          windowControlsOverlay: { visible: boolean; getTitlebarAreaRect(): DOMRect };
        }).windowControlsOverlay;
        const area = overlay.getTitlebarAreaRect();
        const topbar = document.querySelector<HTMLElement>(".topbar")!;
        const actions = topbar.querySelector<HTMLElement>(".topbar__actions")!;
        return {
          visible: overlay.visible,
          usableRight: area.right,
          reserved: innerWidth - area.right,
          paddingRight: parseFloat(getComputedStyle(topbar).paddingRight),
          paddingLeft: parseFloat(getComputedStyle(topbar).paddingLeft),
          actionRight: actions.getBoundingClientRect().right,
          actionLeft: actions.getBoundingClientRect().left,
          leftRight: topbar.querySelector(".topbar__left")!.getBoundingClientRect().right,
        };
      });
      expect(geometry.visible).toBe(true);
      expect(geometry.reserved).toBeGreaterThan(0);
      expect(geometry.usableRight).toBeGreaterThan(0);
      expect(Math.abs(geometry.paddingRight - geometry.reserved - geometry.paddingLeft)).toBeLessThan(2);
      expect(geometry.actionRight).toBeLessThanOrEqual(geometry.usableRight - geometry.paddingLeft + 2);
      expect(geometry.leftRight).toBeLessThanOrEqual(geometry.actionLeft);
      await expect(win.locator(".topbar")).toHaveCSS("app-region", "drag");
      for (const selector of [".topbar__left", ".topbar__menu", ".topbar__memory", ".topbar__actions"]) {
        await expect(win.locator(selector)).toHaveCSS("app-region", "no-drag");
      }
      await win.getByTestId("sidebar-toggle").click({ trial: true });
      await win.locator(".topbar__memory").click({ trial: true });
      await win.locator(".topbar__jobs").click({ trial: true });
      await win.locator(".topbar__approvals").click({ trial: true });
      await win.getByTestId("open-settings").click();
      await win.getByTestId("settings-nav-appearance").click();
      const mode = zoom === 1.25 ? "light" : "dark";
      await win.getByTestId(`theme-mode-${mode}`).click();
      await expect(win.locator("html")).toHaveAttribute("data-theme", mode);
      await win.getByRole("button", { name: "关闭设置", exact: true }).click();
    }
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
