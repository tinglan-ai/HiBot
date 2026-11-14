import { _electron as electron, test } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

test("screenshot @shot", async () => {
  const { ELECTRON_RUN_AS_NODE: _i, ...env } = process.env;
  const app = await electron.launch({ args: [appRoot], env });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.locator(".pill", { hasText: "已连接" }).waitFor({ timeout: 15000 });
  await win.waitForTimeout(600);
  await win.screenshot({ path: resolve(__dirname, "../.tmp/shot-light.png") });
  await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await win.waitForTimeout(400);
  await win.screenshot({ path: resolve(__dirname, "../.tmp/shot-dark.png") });
  await app.close();
});
