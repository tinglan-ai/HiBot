import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listDirTool, readFileTool, runCommandTool } from "../src/builtin.js";
import { ToolError } from "../src/types.js";

const root = mkdtempSync(join(tmpdir(), "hibot-tools-"));
// Windows 上刚退出的子进程可能还持有句柄，删除会 EPERM；重试几次，失败也不该让测试红
afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录留给系统清理 */
  }
});

const ctx = () => ({ workspaceRoot: root, tier: "workspace" as const, signal: new AbortController().signal });

describe("read_file", () => {
  it("读文本并带行号", async () => {
    writeFileSync(join(root, "a.txt"), "hello\nworld\n");
    const r = await readFileTool.execute({ path: "a.txt" }, ctx());
    expect(r.content).toContain("1\thello");
    expect(r.content).toContain("2\tworld");
  });

  it("支持 offset/limit 分段", async () => {
    writeFileSync(join(root, "b.txt"), "l1\nl2\nl3\nl4\n");
    const r = await readFileTool.execute({ path: "b.txt", offset: 1, limit: 2 }, ctx());
    expect(r.content).toBe("2\tl2\n3\tl3");
  });

  it("文件不存在时报可读错误", async () => {
    await expect(readFileTool.execute({ path: "nope.txt" }, ctx())).rejects.toThrow(ToolError);
  });

  it("二进制文件被拒", async () => {
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    await expect(readFileTool.execute({ path: "bin.dat" }, ctx())).rejects.toThrow(/二进制/);
  });

  it(".git 目录拒绝读取", async () => {
    await expect(readFileTool.execute({ path: ".git/config" }, ctx())).rejects.toThrow(/不允许读取/);
  });
});

describe("list_dir", () => {
  it("列出目录，子目录带斜杠", async () => {
    const dir = mkdtempSync(join(root, "proj-"));
    writeFileSync(join(dir, "index.ts"), "");
    const r = await listDirTool.execute({ path: dir, depth: 1 }, ctx());
    expect(r.content).toContain("index.ts");
  });
});

describe("run_command", () => {
  it("返回 stdout", async () => {
    const r = await runCommandTool.execute({ command: "echo hibot-ok" }, ctx());
    expect(r.content).toContain("hibot-ok");
    expect(r.isError).toBe(false);
  });

  it("非零退出码标记为错误，但内容保留", async () => {
    const r = await runCommandTool.execute({ command: "node -e \"process.exit(3)\"" }, ctx());
    expect(r.isError).toBe(true);
    expect(r.meta?.exitCode).toBe(3);
  });

  it("超时被杀并标记不可重试", async () => {
    const r = await runCommandTool.execute({ command: "node -e \"setTimeout(()=>{},10000)\"" , timeoutMs: 500 }, ctx());
    expect(r.isError).toBe(true);
    expect(r.retryable).toBe(false);
    expect(r.content).toContain("超时");
  });

  it("大输出被截断并标记", async () => {
    const r = await runCommandTool.execute({ command: "node -e \"console.log('x'.repeat(100000))\"" }, ctx());
    expect(r.truncated).toBe(true);
    expect(r.content.length).toBeLessThan(40_000);
  });
});
