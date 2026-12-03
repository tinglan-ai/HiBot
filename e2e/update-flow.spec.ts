import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { electronArgs } from "./launch.js";
import { portableZip } from "./portable-zip-fixture.js";

/**
 * 自动更新的整条界面链路：填源 → 检查 → 下载并校验 → 二次确认。
 *
 * 假更新源是本地 node:http 服务（/stable/latest.yml + 一个便携 ZIP），与 e2e/update.spec.ts
 * 用同一套注入方式：**靠产品自己的设置界面填更新源**，不靠环境变量后门——那种后门
 * 一旦存在，就没人能保证真实路径还被走过。
 *
 * **最后一步只走到二次确认，不点「重启并安装」**：那一下会让主进程写待装标记、
 * spawn 安装器并退出应用。假 .exe 起不来，用例只会留一堆副作用；而这里要验的正是
 * "界面把后果说清了没有"。真正安装的那条路由 installer 的用例覆盖。
 */

const PAYLOAD = portableZip("0.2.0");
const GOOD_SHA = createHash("sha512").update(PAYLOAD).digest("base64");

/** 只写宿主真正读的四个顶层字段（见 packages/host/src/update.ts 的 parseLatestYml） */
function latestYml(version: string, sha512: string): string {
  return [
    `version: ${version}`,
    `path: HiBot-${version}-win-x64-portable.zip`,
    `sha512: ${sha512}`,
    `size: ${PAYLOAD.length}`,
    "releaseNotes: |",
    "  修了几处，新增自动更新",
    "",
  ].join("\n");
}

interface Source {
  base: string;
  server: Server;
}

async function startSource(yml: string, payload: Buffer): Promise<Source> {
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    if (path.endsWith("/latest.yml")) {
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(yml);
      return;
    }
    if (path.endsWith(".zip")) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, server };
}

async function stopSource(source: Source): Promise<void> {
  await new Promise<void>((resolve) => source.server.close(() => resolve()));
}

async function launch(home: string): Promise<{ app: ElectronApplication; win: Page }> {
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

test("更新：有新版 → 下载并校验 → 二次确认说清后果 → 取消后一切照旧", async () => {
  test.setTimeout(180_000);
  const source = await startSource(latestYml("0.2.0", GOOD_SHA), PAYLOAD);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-update-flow-"));
  const { app, win } = await launch(home);
  try {
    await win.locator("[data-testid=open-settings]").click();
    await win.getByTestId("settings-nav-update").click();
    await expect(win.locator("[data-testid=settings-update]")).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=update-current]")).toContainText("0.1.0", {
      timeout: 20_000,
    });

    // 保存更新源：保存成功的那句话必须出现，否则后面检查用的是旧地址
    await win.locator("[data-testid=update-feed-url]").fill(source.base);
    await win.locator("[data-testid=update-save]").click();
    await expect(win.locator("[data-testid=update-note]")).toContainText("已保存", {
      timeout: 20_000,
    });

    await win.locator("[data-testid=update-check]").click();
    const result = win.locator("[data-testid=update-result]");
    await expect(result).toContainText("有新版", { timeout: 30_000 });
    await expect(result).toContainText("0.2.0");
    await expect(result).toContainText("修了几处");

    await win.locator("[data-testid=update-download]").click();
    const downloaded = win.locator("[data-testid=update-download-result]");
    await expect(downloaded).toContainText("已下载便携包并校验通过", { timeout: 60_000 });
    // 落盘路径要能看见：文件被隔离、要手动跑一次，都靠这一行找
    await expect(downloaded).toContainText(join(home, "downloads", "HiBot-0.2.0-win-x64-portable.zip"));

    // 主按钮变了，且此时还没有"正在启动安装器"
    const apply = win.locator("[data-testid=update-apply]");
    await expect(apply).toHaveText("立即重启并更新");
    await expect(win.locator("[data-testid=update-applying]")).toHaveCount(0);

    await apply.click();
    const confirm = win.locator("[data-testid=update-apply-confirm]");
    await expect(confirm).toBeVisible();
    // 二次确认必须说清两件会让用户不安的事，否则那一按就像赌博
    await expect(confirm).toContainText("应用会退出");
    await expect(confirm).toContainText("几秒后自动重启");
    await expect(win.locator("[data-testid=update-applying]")).toHaveCount(0);

    await win.locator("[data-testid=update-apply-cancel]").click();
    await expect(confirm).toHaveCount(0);
    await expect(apply).toBeVisible();
    // 取消之后应用照旧可用：保存与检查按钮都还能点
    await expect(win.locator("[data-testid=update-save]")).toBeEnabled();
    await expect(win.locator("[data-testid=update-check]")).toBeEnabled();
  } finally {
    await app.close();
    await stopSource(source);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  }
});
