import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkForUpdate,
  parseUpdateSettings,
  readUpdateSettings,
  writeUpdateSettings,
} from "../src/routes/update.js";
import {
  compareSemver,
  decideUpdateCheck,
  parseLatestYml,
  parseSemver,
  resolveChannelUrl,
} from "../src/update.js";

/** 合法 base64 的 SHA-512 摘要长 88 字符（64 字节 → 86 + "=="） */
const SHA_TOP = `${"A".repeat(86)}==`;
const SHA_LIST = `${"B".repeat(86)}==`;

/** 贴近 electron-builder 的真实产物：顶层 path/sha512 + 缩进的 files 列表 + 块标量说明 */
function latestYml(version: string, notes = "修了灰掉控件报成功的问题"): string {
  return [
    `version: ${version}`,
    "files:",
    `  - url: HiBot-${version}.exe`,
    `    sha512: ${SHA_LIST}`,
    "    size: 1024",
    `path: HiBot-${version}.exe`,
    `sha512: ${SHA_TOP}`,
    "releaseDate: '2026-11-27T10:00:00.000Z'",
    "releaseNotes: |",
    `  ${notes}`,
    "",
  ].join("\n");
}

describe("compareSemver", () => {
  it("按数字段比较，不按字典序", () => {
    expect(compareSemver("1.4.0", "1.3.2")).toBe(1);
    expect(compareSemver("1.9.9", "1.10.0")).toBe(-1);
    expect(compareSemver("2.0.0", "1.99.99")).toBe(1);
  });

  it("相同版本返回 0，前导 v 不影响", () => {
    expect(compareSemver("1.4.0", "1.4.0")).toBe(0);
    expect(compareSemver("v1.4.0", "1.4.0")).toBe(0);
  });

  it("正式版高于预发布版", () => {
    expect(compareSemver("1.4.0", "1.4.0-beta.1")).toBe(1);
    expect(compareSemver("1.4.0-beta.1", "1.4.0")).toBe(-1);
  });

  it("预发布标识里的数字段按数值比，不是字典序", () => {
    expect(compareSemver("1.4.0-beta.10", "1.4.0-beta.9")).toBe(1);
    expect(compareSemver("1.4.0-alpha", "1.4.0-beta")).toBe(-1);
    // 数字段低于含字母的段，先到头的更小
    expect(compareSemver("1.4.0-1", "1.4.0-alpha")).toBe(-1);
    expect(compareSemver("1.4.0-beta", "1.4.0-beta.1")).toBe(-1);
  });

  it("读不懂的版本号返回 null，不猜", () => {
    expect(parseSemver("1.4")).toBeNull();
    expect(compareSemver("1.4", "1.4.0")).toBeNull();
    expect(compareSemver("abc", "1.0.0")).toBeNull();
    expect(compareSemver("", "1.0.0")).toBeNull();
  });
});

describe("parseLatestYml", () => {
  it("读出顶层五个字段，说明里的多行拼成一段", () => {
    const parsed = parseLatestYml(latestYml("0.2.0", "第一行\n  第二行"));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.version).toBe("0.2.0");
    expect(parsed.manifest.file).toBe("HiBot-0.2.0.exe");
    expect(parsed.manifest.releasedAt).toBe("2026-11-27T10:00:00.000Z");
    expect(parsed.manifest.notes).toContain("第一行");
  });

  it("files 列表里缩进的 sha512 不会被当成顶层摘要", () => {
    const parsed = parseLatestYml(latestYml("0.2.0"));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.sha512).toBe(SHA_TOP);
  });

  it("缺 path / 摘要不合法 / 版本读不懂，都如实报错而不是给半个清单", () => {
    expect(parseLatestYml("version: 1.0.0\nsha512: " + SHA_TOP).ok).toBe(false);
    expect(parseLatestYml("version: 1.0.0\npath: a.exe\nsha512: short").ok).toBe(false);
    expect(parseLatestYml("version: 1.0\npath: a.exe\nsha512: " + SHA_TOP).ok).toBe(false);
    expect(parseLatestYml("这不是 yaml").ok).toBe(false);
  });
});

describe("decideUpdateCheck", () => {
  const manifest = {
    version: "0.2.0",
    file: "HiBot-0.2.0.exe",
    sha512: SHA_TOP,
    notes: "修了几处",
    releasedAt: "2026-11-27T10:00:00.000Z",
  };

  it("源上更新 → 有新版，下载地址按通道目录拼好", () => {
    const result = decideUpdateCheck({
      current: "0.1.0",
      channel: "stable",
      feedUrl: "https://updates.example.com/hibot",
      manifest,
    });
    expect(result.state).toBe("available");
    if (result.state !== "available") return;
    expect(result.version).toBe("0.2.0");
    expect(result.downloadUrl).toBe("https://updates.example.com/hibot/stable/HiBot-0.2.0.exe");
    expect(result.sha512).toBe(SHA_TOP);
  });

  it("内测通道的版本走 beta 目录", () => {
    const result = decideUpdateCheck({
      current: "0.1.0",
      channel: "beta",
      feedUrl: "https://updates.example.com/hibot/",
      manifest,
    });
    expect(result.state === "available" && result.downloadUrl).toBe(
      "https://updates.example.com/hibot/beta/HiBot-0.2.0.exe",
    );
  });

  it("同版本或源上更旧 → 已是最新", () => {
    for (const current of ["0.2.0", "0.3.0", "1.0.0"]) {
      const result = decideUpdateCheck({
        current,
        channel: "stable",
        feedUrl: "https://updates.example.com/hibot",
        manifest,
      });
      expect(result.state).toBe("up-to-date");
    }
  });

  it("本机版本读不懂 → 不可用，而不是谎报最新", () => {
    const result = decideUpdateCheck({
      current: "dev",
      channel: "stable",
      feedUrl: "https://updates.example.com/hibot",
      manifest,
    });
    expect(result.state).toBe("unavailable");
  });
});

describe("resolveChannelUrl", () => {
  it("源有路径时补斜杠，不把通道拼到路径末尾", () => {
    expect(resolveChannelUrl("https://a.com/hibot", "stable", "latest.yml")).toBe(
      "https://a.com/hibot/stable/latest.yml",
    );
    expect(resolveChannelUrl("https://a.com/hibot/", "beta", "latest.yml")).toBe(
      "https://a.com/hibot/beta/latest.yml",
    );
  });

  it("GitHub Releases stable/beta 清单与 ZIP 资产使用扁平路径", () => {
    const feed = "https://github.com/tinglan-ai/HiBot/releases/latest/download";
    expect(resolveChannelUrl(feed, "stable", "latest-portable.yml")).toBe(
      `${feed}/latest-portable.yml`,
    );
    expect(resolveChannelUrl(feed, "beta", "latest-portable-beta.yml")).toBe(
      `${feed}/latest-portable-beta.yml`,
    );
    expect(resolveChannelUrl(feed, "beta", "HiBot-0.2.0-win-x64-portable.zip")).toBe(
      `${feed}/HiBot-0.2.0-win-x64-portable.zip`,
    );
    expect(resolveChannelUrl(feed, "stable", "latest.yml")).toBe(`${feed}/latest.yml`);
  });
});

describe("更新设置的信任边界", () => {
  it("留空是合法状态（= 不检查）", () => {
    const parsed = parseUpdateSettings({ feedUrl: "  ", channel: "stable" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.settings.feedUrl).toBe("");
  });

  it("只收 http/https；file:// 与乱写的地址当场 400", () => {
    const cases = ["file:///C:/updates", "ftp://a.com/x", "不是一个地址", "javascript:alert(1)"];
    for (const feedUrl of cases) {
      const parsed = parseUpdateSettings({ feedUrl, channel: "stable" });
      expect(parsed.ok).toBe(false);
    }
  });

  it("通道与自动检查的类型都严格校验", () => {
    expect(parseUpdateSettings({ feedUrl: "", channel: "nightly" }).ok).toBe(false);
    expect(parseUpdateSettings({ feedUrl: "", channel: "stable" })).toEqual({
      ok: true,
      settings: { feedUrl: "", channel: "stable" },
    });
    expect(parseUpdateSettings(null).ok).toBe(false);
  });
});

describe("checkForUpdate 对着一个真的本地更新源", () => {
  let server: Server;
  let base = "";
  let mode: "ok" | "missing" | "broken" = "ok";

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (mode === "missing") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === "broken") {
        res.writeHead(200, { "content-type": "text/yaml" });
        res.end("这个文件不是 latest.yml");
        return;
      }
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(latestYml("0.2.0"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("有新版时返回 available，并带上完整下载地址", async () => {
    mode = "ok";
    const result = await checkForUpdate({ feedUrl: base, channel: "stable" }, "0.1.0");
    expect(result.state).toBe("available");
    if (result.state !== "available") return;
    expect(result.downloadUrl).toBe(`${base}/stable/HiBot-0.2.0.exe`);
  });

  it("同版本返回 up-to-date", async () => {
    mode = "ok";
    const result = await checkForUpdate({ feedUrl: base, channel: "stable" }, "0.2.0");
    expect(result.state).toBe("up-to-date");
  });

  it("源返回 404 与清单损坏都落成 unavailable，并说清原因", async () => {
    mode = "missing";
    const notFound = await checkForUpdate({ feedUrl: base, channel: "stable" }, "0.1.0");
    expect(notFound.state).toBe("unavailable");
    if (notFound.state === "unavailable") expect(notFound.reason).toContain("404");

    mode = "broken";
    const broken = await checkForUpdate({ feedUrl: base, channel: "stable" }, "0.1.0");
    expect(broken.state).toBe("unavailable");
  });

  it("没配源时不去请求网络，直接说还没填", async () => {
    const result = await checkForUpdate({ feedUrl: "", channel: "stable" }, "0.1.0");
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") expect(result.reason).toContain("还没填更新源");
  });
});

describe("更新设置的读写", () => {
  it("写进去再读回来是同一份；坏文件退回默认值", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "hibot-update-"));

    expect(readUpdateSettings(dir).feedUrl).toBe("");
    writeUpdateSettings(dir, { feedUrl: "https://a.com/x", channel: "beta" });
    expect(readUpdateSettings(dir)).toEqual({ feedUrl: "https://a.com/x", channel: "beta" });

    writeFileSync(join(dir, "update.json"), "{ 坏掉的 json", "utf8");
    expect(readUpdateSettings(dir).feedUrl).toBe("");
  });
});
