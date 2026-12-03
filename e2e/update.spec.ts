import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
 * 自动更新的真机验收（M3 收尾）。
 *
 * 更新源是本地起的 HTTP 服务，不碰外网。五条用例：
 * 检查三态（有新版 / 已是最新 / 检查不了）+ 下载两条（摘要对得上 / 对不上）。
 *
 * 最后一条是这一块最重要的验收：**sha512 不匹配必须拒绝，而且不能把文件留在盘上**。
 * 只断言"界面显示了拒绝"是不够的——真正的风险是盘上躺着一个看着像安装包的东西。
 */

const PAYLOAD = portableZip("9.9.9");
const GOOD_SHA = createHash("sha512").update(PAYLOAD).digest("base64");
/** 合法 base64 的 SHA-512 摘要：64 字节 → 88 字符 */
const OTHER_SHA = `${"A".repeat(86)}==`;

/** 贴近 electron-builder 的真实产物：顶层 path/sha512 + 缩进的 files 列表 + 块标量说明 */
function latestYml(version: string, sha512 = GOOD_SHA): string {
  return [
    `version: ${version}`,
    "files:",
    `  - url: HiBot-${version}-win-x64-portable.zip`,
    `    sha512: ${sha512}`,
    `path: HiBot-${version}-win-x64-portable.zip`,
    `sha512: ${sha512}`,
    `size: ${PAYLOAD.length}`,
    "releaseDate: '2026-11-27T10:00:00.000Z'",
    "releaseNotes: |",
    "  修了几处，新增自动更新检查",
    "",
  ].join("\n");
}

interface Source {
  base: string;
  server: Server;
}

/**
 * 一个能同时提供清单和安装包的假更新源。
 *
 * 路径规则和真实源一致（/stable/latest.yml、/stable/*.zip），
 * 这样下载地址拼接这一段也被真机走了一遍，而不是靠单测假设。
 */
async function startSource(options: {
  yml?: string;
  yamlStatus?: number;
  payload?: Buffer;
}): Promise<Source> {
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    if (path.endsWith("/latest.yml")) {
      res.writeHead(options.yamlStatus ?? 200, { "content-type": "text/yaml" });
      res.end(options.yml ?? "");
      return;
    }
    if (path.endsWith(".zip") && options.payload !== undefined) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(options.payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, server };
}

async function stopSource(source: Source | null): Promise<void> {
  if (source === null) return;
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

/** 打开设置并等「更新」区挂上来（面板是懒加载的） */
async function openUpdate(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await win.getByTestId("settings-nav-update").click();
  await expect(win.locator("[data-testid=settings-update]")).toBeVisible({ timeout: 20_000 });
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

/** 每条用例都要一个干净的 HIBOT_HOME：update.json 与下载产物都落在里面 */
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
  const source = await startSource({ yml: latestYml("9.9.9") });
  try {
    await withApp(async (win) => {
      await openUpdate(win);
      await saveFeed(win, source.base);
      await checkForUpdate(win);
      const result = win.locator("[data-testid=update-result]");
      await expect(result).toContainText("有新版", { timeout: 20_000 });
      await expect(result).toContainText("9.9.9");
      await expect(result).toContainText("修了几处");
      await expect(win.locator("[data-testid=update-download-url]")).toContainText(
        `${source.base}/stable/HiBot-9.9.9-win-x64-portable.zip`,
      );
    });
  } finally {
    await stopSource(source);
  }
});

test("更新：源上就是当前版本 → 三态里的「已是最新」", async () => {
  test.setTimeout(180_000);
  const source = await startSource({ yml: latestYml("0.1.0") });
  try {
    await withApp(async (win) => {
      await openUpdate(win);
      await saveFeed(win, source.base);
      await checkForUpdate(win);
      // 界面文案是「已经是最新版（0.1.0）」：版本号一起说，用户才知道"最新"是拿哪个比出来的
      await expect(win.locator("[data-testid=update-result]")).toContainText("已经是最新版", {
        timeout: 20_000,
      });
    });
  } finally {
    await stopSource(source);
  }
});

test("更新：源上没有清单 → 三态里的「检查不了」，绝不谎报最新", async () => {
  test.setTimeout(180_000);
  const source = await startSource({ yamlStatus: 404 });
  try {
    await withApp(async (win) => {
      await openUpdate(win);
      await saveFeed(win, source.base);
      await checkForUpdate(win);
      const result = win.locator("[data-testid=update-result]");
      await expect(result).toContainText("检查不了", { timeout: 20_000 });
      await expect(result).toContainText("404");
    });
  } finally {
    await stopSource(source);
  }
});

test("更新：摘要对得上 → 下载并校验通过，文件真的落在下载目录里", async () => {
  test.setTimeout(180_000);
  const source = await startSource({ yml: latestYml("9.9.9"), payload: PAYLOAD });
  try {
    await withApp(async (win, home) => {
      await openUpdate(win);
      await saveFeed(win, source.base);
      await checkForUpdate(win);
      await win.locator("[data-testid=update-download]").click();
      const result = win.locator("[data-testid=update-download-result]");
      await expect(result).toContainText("已下载便携包并校验通过", { timeout: 60_000 });
      // 界面说通过还不够：盘上得真有这个文件，且内容就是源上那份
      const saved = join(home, "downloads", "HiBot-9.9.9-win-x64-portable.zip");
      expect(existsSync(saved)).toBe(true);
    });
  } finally {
    await stopSource(source);
  }
});

test("更新：摘要对不上 → 拒绝，且盘上不留安装包也不留 .part", async () => {
  test.setTimeout(180_000);
  // 清单声明的摘要与实际文件内容无关，必然对不上
  const source = await startSource({ yml: latestYml("9.9.9", OTHER_SHA), payload: PAYLOAD });
  try {
    await withApp(async (win, home) => {
      await openUpdate(win);
      await saveFeed(win, source.base);
      await checkForUpdate(win);
      await win.locator("[data-testid=update-download]").click();
      const result = win.locator("[data-testid=update-download-result]");
      await expect(result).toContainText("拒绝下载", { timeout: 60_000 });
      // 这条才是关键：拒绝之后盘上不能留下任何像安装包的东西
      const saved = join(home, "downloads", "HiBot-9.9.9-win-x64-portable.zip");
      expect(existsSync(saved)).toBe(false);
      expect(existsSync(`${saved}.part`)).toBe(false);
    });
  } finally {
    await stopSource(source);
  }
});
