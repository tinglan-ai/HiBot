import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, test } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

test("screenshot @shot", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-shot-"));
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  // 截图用 echo 脚本：这张图要展示的是"对话长什么样"，不是"没配模型的报错长什么样"
  const app = await electron.launch({
    args: [appRoot],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    // 无头窗口里 CSS 动画不推进，弹层会停在 opacity:0；截图前关掉动画
    await win.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
    await win.locator(".pill", { hasText: "已连接" }).waitFor({ timeout: 20000 });

    await win.locator("[data-testid=composer]").fill("帮我把这周的销售数据整理成一个表格");
    await win.locator("[data-testid=composer]").press("Enter");
    await win.locator(".caret").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
    await win.waitForTimeout(500);

    await win.screenshot({ path: resolve(__dirname, "../.tmp/chat-light.png") });
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(300);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/chat-dark.png") });
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});