import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { searchFilesTool } from "../src/builtin-search.js";

const root = mkdtempSync(join(tmpdir(), "hibot-search-"));
// Windows 上句柄可能没放干净；删不掉就留给系统清理，不该让测试变红
afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录留给系统清理 */
  }
});

/** 每个用例一个独立工作区，免得前面用例写下的文件混进断言。 */
function makeWorkspace(): string {
  return mkdtempSync(join(root, "ws-"));
}

/** search 只读，用只读档跑，顺便证明它不需要更高档位。 */
function ctxOf(workspaceRoot: string) {
  return { workspaceRoot, tier: "readonly" as const, signal: new AbortController().signal };
}

describe("search_files", () => {
  it("文件名 glob 只比文件名，子目录里的也算命中", async () => {
    const ws = makeWorkspace();
    mkdirSync(join(ws, "sub"));
    writeFileSync(join(ws, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(ws, "b.tsx"), "export const b = 2;\n");
    writeFileSync(join(ws, "sub", "c.ts"), "export const c = 3;\n");

    const r = await searchFilesTool.execute({ pattern: "*.ts" }, ctxOf(ws));
    expect(r.content).toContain("a.ts");
    expect(r.content).toContain("sub/c.ts"); // Windows 下也必须是正斜杠
    expect(r.content).not.toContain("b.tsx");
  });

  it("pattern 带 / 时按相对路径匹配", async () => {
    const ws = makeWorkspace();
    mkdirSync(join(ws, "src"));
    writeFileSync(join(ws, "src", "x.ts"), "");
    writeFileSync(join(ws, "y.ts"), "");

    const r = await searchFilesTool.execute({ pattern: "src/*.ts" }, ctxOf(ws));
    expect(r.content).toContain("src/x.ts");
    expect(r.content).not.toContain("y.ts");
  });

  it("内容正则给 路径:行号: 行内容，默认不区分大小写", async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, "m.ts"), "const a = 1;\n// TODO: 改掉\nexport { a };\n");

    const r = await searchFilesTool.execute({ content: "todo" }, ctxOf(ws));
    expect(r.content).toContain("m.ts:2: // TODO: 改掉");
  });

  it("跳过 node_modules", async () => {
    const ws = makeWorkspace();
    mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "needle\n");
    writeFileSync(join(ws, "app.js"), "needle\n");

    const r = await searchFilesTool.execute({ content: "needle" }, ctxOf(ws));
    expect(r.content).toContain("app.js:1: needle");
    expect(r.content).not.toContain("node_modules");
  });

  it("超过 maxResults 就停并注明", async () => {
    const ws = makeWorkspace();
    for (let i = 0; i < 5; i += 1) writeFileSync(join(ws, `n${i}.txt`), "x\n");

    const r = await searchFilesTool.execute({ pattern: "*.txt", maxResults: 2 }, ctxOf(ws));
    expect(r.content.match(/n\d\.txt/g) ?? []).toHaveLength(2);
    expect(r.content).toContain("上限");
    expect(r.truncated).toBe(true);
  });

  it("非法正则给可读的中文错误", async () => {
    const ws = makeWorkspace();
    await expect(searchFilesTool.execute({ content: "(" }, ctxOf(ws))).rejects.toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringContaining("正则写法有问题"),
    });
  });

  it("pattern 和 content 都不给时报错", async () => {
    const ws = makeWorkspace();
    await expect(searchFilesTool.execute({}, ctxOf(ws))).rejects.toMatchObject({
      code: "BAD_ARGS",
      message: expect.stringContaining("至少给一个"),
    });
  });

  it("二进制文件不出现在结果里", async () => {
    const ws = makeWorkspace();
    // "MAGIC" + NUL + 控制字节：按名字搜和按内容搜都不该出现
    writeFileSync(join(ws, "bin.dat"), Buffer.from([0x4d, 0x41, 0x47, 0x49, 0x43, 0x00, 0x01]));
    writeFileSync(join(ws, "text.dat"), "MAGIC\n");

    const byName = await searchFilesTool.execute({ pattern: "*.dat" }, ctxOf(ws));
    expect(byName.content).toContain("text.dat");
    expect(byName.content).not.toContain("bin.dat");

    const byContent = await searchFilesTool.execute({ content: "MAGIC" }, ctxOf(ws));
    expect(byContent.content).toContain("text.dat:1: MAGIC");
    expect(byContent.content).not.toContain("bin.dat");
  });

  it("密钥文件不出现在结果里（search 的输出没有逐次审批）", async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, ".env"), "API_KEY=secret-123\n");
    writeFileSync(join(ws, "notes.md"), "API_KEY 在 .env 里\n");

    const r = await searchFilesTool.execute({ content: "API_KEY" }, ctxOf(ws));
    expect(r.content).toContain("notes.md:1: API_KEY 在 .env 里");
    expect(r.content).not.toContain("secret-123");
    expect(r.content).not.toContain(".env:");
  });

  it("npm / docker 凭据文件也不出现在结果里", async () => {
    const ws = makeWorkspace();
    mkdirSync(join(ws, ".docker"), { recursive: true });
    writeFileSync(join(ws, ".npmrc"), "//registry.npmjs.org/:_authToken=secret-npm\n");
    writeFileSync(join(ws, ".docker", "config.json"), '{"auths":{"x":"secret-docker"}}\n');
    writeFileSync(join(ws, "notes.md"), "authToken 在 .npmrc 里，auths 在 docker config 里\n");

    const r = await searchFilesTool.execute({ content: "authToken|auths" }, ctxOf(ws));
    expect(r.content).toContain("notes.md:1:");
    expect(r.content).not.toContain("secret-npm");
    expect(r.content).not.toContain("secret-docker");
    expect(r.content).not.toContain(".npmrc:");
    expect(r.content).not.toContain(".docker/config.json:");
  });
});
