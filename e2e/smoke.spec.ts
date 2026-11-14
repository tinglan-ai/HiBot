import { _electron as electron, expect, test } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 垂直切片的验收：窗口能起来，主进程宿主能连上，UI 显示"已连接"。
 * 这是 ADR-0001 验证方式的第一步。
 */
test("应用启动后窗口可见且宿主已连接", async () => {
  // 关键：某些环境会设置 ELECTRON_RUN_AS_NODE=1，那会让 electron.exe 退化成纯 Node，
  // 永远起不了窗口。必须显式清掉（真实用户机器上也可能被 CI 或工具链污染）。
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;

  const app = await electron.launch({ args: [appRoot], env });

  const window = await app.firstWindow();
  await window.waitForLoadState("domcontentloaded");

  // 标题存在
  await expect(window.locator(".brand")).toHaveText("HiBot");

  // 宿主连上后 pill 变"已连接"
  const pill = window.locator(".pill");
  await expect(pill).toHaveText(/已连接/, { timeout: 15_000 });

  // 健康探测的细节渲染出来了
  await expect(window.locator("dt", { hasText: "协议版本" })).toBeVisible();
  await expect(window.locator("dd", { hasText: /^v\d+$/ })).toBeVisible();

  // 宿主地址是对的
  const origin = await window.evaluate(() => window.hibot.origin);
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

  await app.close();
});
