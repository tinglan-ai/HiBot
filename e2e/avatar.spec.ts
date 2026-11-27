import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/** 1×1 透明 PNG：只验证"文件能走过裁剪/上传/落库"，不验证画质 */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3VAAAAAElFTkSuQmCC",
  "base64",
);

async function openApp(home = mkdtempSync(join(tmpdir(), "hibot-e2e-avatar-"))) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      win,
      async close(): Promise<void> {
        await app.close();
        // Windows 上 Electron 刚退出时文件可能还被占着；收尾失败不该把已通过的用例判红
        try {
          try {

            rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

          } catch {

            // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

          }
        } catch {
          /* 交给系统清理 */
        }
      },
      async closeKeepHome(): Promise<void> {
        await app.close();
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    try {
      try {

        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

      } catch {

        // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

      }
    } catch {
      /* 交给系统清理 */
    }
    throw error;
  }
}

test("内置预设头像可选，保存后重启还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-avatar-preset-"));
  try {
    {
      const session = await openApp(home);
      const { win } = session;
      await win.locator("[data-testid=bot-edit]").click();
      await expect(win.locator("[data-testid=bot-form]")).toBeVisible();
      // 预设分两类：手写 SVG 与生图位图。分开断言，加一张位图不会让"矢量多少张"这条也跟着红。
      await expect(win.locator("[data-testid^=avatar-preset-] svg")).toHaveCount(12);
      await expect(win.locator("[data-testid^=avatar-preset-] img")).toHaveCount(7);
      await win.locator("[data-testid=avatar-preset-animal-cat]").click();
      await expect(win.locator("[data-testid=avatar-preset-animal-cat]")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await win.locator("[data-testid=bot-save]").click();
      await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
      // 左栏显示的是 SVG 预设，而不是 emoji
      await expect(win.locator("[data-testid=bot-item] svg")).toHaveCount(1);
      await session.closeKeepHome();
    }
    {
      const session = await openApp(home);
      const { win } = session;
      await expect(win.locator("[data-testid=bot-item] svg")).toHaveCount(1, { timeout: 20_000 });
      await win.locator("[data-testid=bot-edit]").click();
      await expect(win.locator("[data-testid=avatar-preset-animal-cat]")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await session.closeKeepHome();
    }
  } finally {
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
});

test("上传图片：裁剪确认后生成 blob，界面显示的是上传图", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    await win.locator("[data-testid=bot-edit]").click();
    await win.locator("[data-testid=avatar-upload]").click();
    await expect(win.locator("[data-testid=avatar-crop]")).toBeVisible();

    await win.locator("[data-testid=avatar-file]").setInputFiles({
      name: "avatar.png",
      mimeType: "image/png",
      buffer: TINY_PNG,
    });
    await expect(win.locator("[data-testid=avatar-crop-viewport]")).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=avatar-crop-confirm]")).toBeEnabled();
    await win.locator("[data-testid=avatar-crop-confirm]").click();

    await expect(win.locator("[data-testid=avatar-crop]")).toHaveCount(0, { timeout: 20_000 });
    // 只认预览区那张：生图预设本身也是 <img>，宽泛选择器会一次匹配到八张。
    const preview = win.locator(".avatar-picker__preview img");
    await expect(preview).toBeVisible();
    const src = await preview.getAttribute("src");
    expect(src).toContain("/v1/avatars/");
    // 光 src 对不算数：**图必须真被浏览器解码出来**。2026-11-24 之前这里只断言字符串，
    // 而 CSP 的 img-src 没放行宿主 origin（渲染器是 file:// 载入的，'self' 不含 127.0.0.1），
    // 于是上传头像在真机上一直是裂图——src 完全正确，图却从来没显示过。
    await expect
      .poll(
        async () =>
          await preview.evaluate((el: HTMLImageElement) => el.naturalWidth),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
    await expect(win.locator("[data-testid=bot-item] img")).toBeVisible();
  } finally {
    await session.close();
  }
});
