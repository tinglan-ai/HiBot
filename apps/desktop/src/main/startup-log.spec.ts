import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStartupLog } from "./startup-log.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-startup-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("启动期日志", () => {
  it("stage 把阶段写进文件：文件名带时间与 pid，行里带 ISO 时间与 JSON 字段", () => {
    const dir = tempDir();
    const at = new Date(2026, 10, 15, 5, 6, 7).getTime();
    const log = createStartupLog({ dir, now: () => at, pid: 4321 });

    log.stage("enter", { platform: "win32", version: "0.1.0" });
    log.close();

    expect(basename(log.file)).toBe("startup-20261115-050607-4321.log");
    const lines = readFileSync(log.file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith("[" + new Date(at).toISOString() + "] boot:enter ")).toBe(true);
    const payload = JSON.parse((lines[0] ?? "").slice((lines[0] ?? "").indexOf("{")));
    expect(payload).toEqual({ platform: "win32", version: "0.1.0" });
  });

  it("只保留最近 20 份启动日志，最旧的先删", () => {
    const dir = tempDir();
    // 造 25 份"以前启动留下的"文件；文件名里的时间戳全部早于本次
    for (let i = 0; i < 25; i += 1) {
      const index = String(i).padStart(2, "0");
      writeFileSync(join(dir, "startup-20260101-0000" + index + "-" + String(1000 + i) + ".log"), "");
    }

    const log = createStartupLog({
      dir,
      now: () => new Date(2026, 10, 15, 5, 6, 7).getTime(),
      pid: 9999,
    });
    log.stage("enter", {});

    const kept = readdirSync(dir)
      .filter((name) => name.startsWith("startup-") && name.endsWith(".log"))
      .toSorted();
    expect(kept).toHaveLength(20);
    expect(kept).toContain(basename(log.file));
    // 最旧的 6 份被清掉，最近 20 份仍在
    expect(kept).not.toContain("startup-20260101-000000-1000.log");
    expect(kept).toContain("startup-20260101-000024-1024.log");
  });

  it("目录不可写时退到系统临时目录，且任何写失败都不抛", () => {
    const dir = tempDir();
    // 拿一个普通文件冒充目录：mkdir 必然失败，模拟"数据目录不可写"
    const notADir = join(dir, "logs-is-a-file");
    writeFileSync(notADir, "");

    const log = createStartupLog({ dir: notADir, pid: 123 });
    expect(log.file.startsWith(tmpdir())).toBe(true);
    expect(() => log.stage("enter", { ok: true })).not.toThrow();
    expect(existsSync(log.file)).toBe(true);

    // 写进去之后关掉再写也不抛
    log.close();
    expect(() => log.stage("quit", { reason: "test" })).not.toThrow();
  });
});
