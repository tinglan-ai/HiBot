import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { downloadUpdate, safeFileName } from "../src/update-download.js";

/**
 * 下载 + 摘要校验。
 *
 * 这一组要证明的是**坏东西不会留在盘上**，不是"函数返回了一个字符串"：
 * 摘要对不上时必须连临时文件一起清掉——留下半个 .part，用户下次看到
 * 一个像是安装包的文件，那才是真正危险的。
 */

const PAYLOAD = Buffer.from("假的安装包内容：HiBot 0.2.0", "utf8");
const GOOD = createHash("sha512").update(PAYLOAD).digest("base64");
const BAD = createHash("sha512").update("另一份内容").digest("base64");

describe("safeFileName", () => {
  it("只留文件名，路径穿越被剥掉", () => {
    expect(safeFileName("HiBot-0.2.0.exe")).toBe("HiBot-0.2.0.exe");
    expect(safeFileName("../evil.exe")).toBe("evil.exe");
    expect(safeFileName("sub/dir/HiBot.exe")).toBe("HiBot.exe");
    expect(safeFileName("C:\\updates\\HiBot.exe")).toBe("HiBot.exe");
  });

  it("空名与点目录直接拒绝", () => {
    expect(safeFileName("")).toBeNull();
    expect(safeFileName("..")).toBeNull();
    expect(safeFileName('bad"name.exe')).toBeNull();
  });

  it("任何返回值要么是 null，要么是不含分隔符/非法字符的纯文件名", () => {
    // Windows 的 basename 会把 "a:b" 当成「驱动器:文件名」，剩下 b.exe；
    // POSIX 上则整串带着冒号，被正则拒掉。两种结果都安全，所以断言安全属性而不是具体值。
    for (const raw of ["a:b.exe", "x*y.exe", 'q"q.exe', "a/b.exe", "a\\b.exe"]) {
      const name = safeFileName(raw);
      if (name === null) continue;
      expect(name).not.toMatch(/[\\/:*?"<>|]/);
      expect(name).not.toContain("..");
    }
  });
});

describe("downloadUpdate 对着一个真的本地源", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url?.includes("missing") === true) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(PAYLOAD);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("摘要一致：文件落盘，内容一字不差", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "hibot-dl-ok-"));
    const result = await downloadUpdate({
      version: "0.2.0",
      fileName: "HiBot-0.2.0.exe",
      sha512: GOOD,
      downloadUrl: `${base}/file/HiBot-0.2.0.exe`,
      targetDir,
    });
    expect(result.state).toBe("downloaded");
    if (result.state !== "downloaded") return;
    expect(result.bytes).toBe(PAYLOAD.length);
    expect(result.path).toBe(join(targetDir, "HiBot-0.2.0.exe"));
    expect(readFileSync(result.path).equals(PAYLOAD)).toBe(true);
  });

  it("摘要不一致：拒绝，且连 .part 临时文件都不留", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "hibot-dl-bad-"));
    const result = await downloadUpdate({
      version: "0.2.0",
      fileName: "HiBot-0.2.0.exe",
      sha512: BAD,
      downloadUrl: `${base}/file/HiBot-0.2.0.exe`,
      targetDir,
    });
    expect(result.state).toBe("rejected");
    expect(existsSync(join(targetDir, "HiBot-0.2.0.exe"))).toBe(false);
    expect(existsSync(join(targetDir, "HiBot-0.2.0.exe.part"))).toBe(false);
  });

  it("源上没这个文件：unavailable，盘上什么都不留", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "hibot-dl-404-"));
    const result = await downloadUpdate({
      version: "0.2.0",
      fileName: "HiBot-0.2.0.exe",
      sha512: GOOD,
      downloadUrl: `${base}/missing/HiBot-0.2.0.exe`,
      targetDir,
    });
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") expect(result.reason).toContain("404");
    expect(existsSync(join(targetDir, "HiBot-0.2.0.exe"))).toBe(false);
  });

  it("清单里给的是路径穿越名：只写到下载目录之内", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "hibot-dl-escape-"));
    const result = await downloadUpdate({
      version: "0.2.0",
      fileName: "../escaped.exe",
      sha512: GOOD,
      downloadUrl: `${base}/file/HiBot-0.2.0.exe`,
      targetDir,
    });
    expect(result.state).toBe("downloaded");
    if (result.state !== "downloaded") return;
    // 关键断言：落点在下载目录内，不是它的上级
    expect(result.path).toBe(join(targetDir, "escaped.exe"));
    expect(existsSync(result.path)).toBe(true);
  });
});
