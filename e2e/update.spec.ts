import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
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

/**
 * 自动更新「检查」的三态真机验收（M3 收尾）。
 *
 * 更新源是本地起的 HTTP 服务，不碰外网；三条用例分别对应
 * 「有新版 / 已是最新 / 检查不了」，与交接文档 §3.1 的验收一致。
 *
 * **不覆盖**"下载后 sha512 不匹配就拒绝安装"：本轮只有检查，没有下载环节。
 * 那条验收要等下载实现之后才验得了，别在这里假装验过。
 */

/** 合法 base64 的 SHA-512 摘要长 88 字符（64 字节 → 86 + "=="） */
const SHA512 = `${"A".repeat(86)}==`;

/** 贴近 electron-builder 的真实产物：顶层 path/sha512 + 缩进的 files 列表 + 块标量说明 */
function latestYml(version: string): string {
  return [
    `version: ${version}`,
    "files:",
    `  - url: HiBot-${version}.exe`,
    `    sha512: ${SHA512}`,
    "    size: 1024",
    `path: HiBot-${version}.exe`,
    `sha512: ${SHA512}`,
    "releaseDate: '2026-11-27T10:00:00.000Z'",
    "releaseNotes: |",
    "  修了几处，新增自动更新检查",
    "",
  ].join("\n");
}

interface Feed {
  base: string;
  server: Server;
}

/** 起一个只回一页的更新源。status 给 404 就是"源上没有这个清单" */
async function startFeed(status: number, body: string): Promise<Feed> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "text/yaml" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, server };
}

async function stopFeed(feed: Feed | null): Promise<void> {
  if (feed === null) return;
  await new Promise<void>((resolve) => feed.server.close(() => resolve()));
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

/** 打开设置并等「更新」区挂上来（面板是懒加载的） */
async function openUpdate(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await expect(win.locator("[data-testid=settings-update]")).toBeVisible({ timeout: 20_000 });
  // 当前版本来自宿主（package.json），不是渲染器自己猜的
  await expect(win.locator("[data-testid=update-current]")).toContainText("0.1.0", {
    timeout: 20_000,
  });
}

async function saveFeed(win: Page, feedUrl: string): Promise<void> {
  await win.locator("[data-testid=update-feed-url]").fill(feedUrl);
  await win.locator("[data-testid=update-save]").click();
  await expect(win.locator("[data-testid=update-note]")).toContainText("已保存", {
    timeout: 20_000,
  });
}

async function checkForUpdate(win: Page): Promise<void> {
  await win.locator("[data-testid=update-check]").click();
  await expect(win.locator("[data-testid=update-result]")).toBeVisible({ timeout: 30_000 });
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

/** 每条用例都要一个干净的 HIBOT_HOME：update.json 会落在里面，共用会互相污染 */
async function withApp(run: (win: Page, home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-update-"));
  const started = await launch(home);
  try {
    await run(started.win, home);
  } finally {
    await started.app.close();
    cleanup(home);
  }
}

test("更新：源上有新版 → 三态里的「有新版」，并给出下载地址", async () => {
  test.setTimeout(180_000);
  const feed = await startFeed(200, latestYml("9.9.9"));
  try {
    await withApp(async (win) => {
      await openUpdate(win);
      await saveFeed(win, feed.base);
      await checkForUpdate(win);
      const result = win.locator("[data-testid=update-result]");
      await expect(result).toContainText("有新版", { timeout: 20_000 });
      await expect(result).toContainText("9.9.9");
      await expect(result).toContainText("修了几处");
      // 下载地址按"源 + 通道目录 + 文件名"拼，界面不用知道目录规则
      await expect(win.locator("[data-testid=update-download-url]")).toContainText(
        `${feed.base}/stable/HiBot-9.9.9.exe`,
      );
    });
  } finally {
    await stopFeed(feed);
  }
});

test("更新：源上就是当前版本 → 三态里的「已是最新」", async () => {
  test.setTimeout(180_000);
  const feed = await startFeed(200, latestYml("0.1.0"));
  try {
    await withApp(async (win) => {
      await openUpdate(win);
      await saveFeed(win, feed.base);
      await checkForUpdate(win);
      await expect(win.locator("[data-testid=update-result]")).toContainText("已是最新", {
        timeout: 20_000,
      });
    });
  } finally {
    await stopFeed(feed);
  }
});

test("更新：源上没有清单 → 三态里的「检查不了」，绝不谎报最新", async () => {
  test.setTimeout(180_000);
  const feed = await startFeed(404, "");
  try {
    await withApp(async (win) => {
      await openUpdate(win);
      await saveFeed(win, feed.base);
      await checkForUpdate(win);
      const result = win.locator("[data-testid=update-result]");
      await expect(result).toContainText("检查不了", { timeout: 20_000 });
      // 原因要具体：只说"失败了"等于没说
      await expect(result).toContainText("404");
    });
  } finally {
    await stopFeed(feed);
  }
});
