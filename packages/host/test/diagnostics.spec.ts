import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HealthResponse } from "@hibot/protocol";
import { createMessagesRepo, defaultMigrationsDir, migrate, openDb } from "@hibot/store";
import {
  LOG_ENTRY_MAX_BYTES,
  buildDiagnostics,
  describeSecretHit,
  diagnosticsFileName,
  redactConfigText,
  redactHome,
  tailText,
  type DbStats,
  type DiagnosticsDeps,
  type DirEntry,
} from "../src/diagnostics.js";
import { crc32, createZip } from "../src/zip.js";
import { readTableStats } from "../src/routes/diagnostics.js";
import { auth, makeHost } from "./helpers.js";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/**
 * 假文件系统。
 *
 * 键必须是 path.join 拼出来的同一个串：实现里用 join 拼路径，测试这边用别的写法拼
 * 就会变成"文件不存在"，于是测出来的只是"缺文件不报错"这条降级路径。
 */
function makeFakeFs(files: Record<string, string>) {
  const store = new Map(Object.entries(files));
  const mtimes = new Map<string, number>();
  return {
    readTextFile(path: string): string | null {
      return store.get(path) ?? null;
    },
    listDir(dir: string): DirEntry[] {
      const entries: DirEntry[] = [];
      for (const path of store.keys()) {
        if (!path.startsWith(dir)) continue;
        const name = path.slice(dir.length).replace(/^[\\/]/, "");
        // 只列直接子文件，不递归
        if (name === "" || name.includes("\\") || name.includes("/")) continue;
        entries.push({ name, mtimeMs: mtimes.get(path) ?? 0 });
      }
      return entries;
    },
    setMtime(path: string, mtimeMs: number): void {
      mtimes.set(path, mtimeMs);
    },
  };
}

const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  dbVersion: 24,
  uptimeMs: 1234,
  protocolVersion: 1,
  search: "fts5",
};

const DATA_DIR = "C:\\Users\\admin\\.hibot";
const LOG_DIR = join(DATA_DIR, "logs");

function makeDeps(overrides: Partial<DiagnosticsDeps> = {}): DiagnosticsDeps {
  const fs = makeFakeFs({
    [join(LOG_DIR, "main.log")]: `{"level":"info","msg":"宿主已启动"}\n`,
  });
  return {
    version: "0.1.0",
    dataDir: DATA_DIR,
    // 固定时间：包里所有时间戳都要可复现
    now: new Date(2026, 10, 27, 19, 45, 5).getTime(),
    platform: { os: "win32", arch: "x64", node: "v22.12.0", electron: "33.0.0" },
    health: HEALTH,
    readTextFile: (path) => fs.readTextFile(path),
    listDir: (dir) => fs.listDir(dir),
    dbStats: () => ({ schemaVersion: 24, tables: { sessions: 3, messages: 42 } }),
    ...overrides,
  };
}

function entryText(entries: ReadonlyArray<{ name: string; data: Uint8Array }>, name: string): string {
  const entry = entries.find((item) => item.name === name);
  if (entry === undefined) throw new Error(`包里没有 ${name}`);
  return DECODER.decode(entry.data);
}

function readU16(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(at, true);
}

function readU32(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);
}

/**
 * 解析本机该用哪个 tar。
 *
 * Windows 的默认 PATH 里常把 Git-Bash 的 GNU tar 排在系统自带 bsdtar 前面，
 * 而 GNU tar 会把 `D:\...` 里的冒号当远程主机名，列包/解压直接失败。
 * 所以 win32 上优先用 %SystemRoot%\System32\tar.exe（bsdtar，行为最接近真实
 * Windows 环境）；它不存在才回退 PATH 里的 "tar"。
 */
function resolveTar(): string | null {
  if (process.platform === "win32") {
    const systemTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    if (existsSync(systemTar)) return systemTar;
  }
  try {
    execFileSync("tar", ["--version"], { stdio: "ignore" });
    return "tar";
  } catch {
    return null;
  }
}

const TAR_CMD = resolveTar();

/**
 * GNU tar 需要 --force-local 才会把 `D:\...` 当本地路径；bsdtar 不认这个参数，
 * 所以只在探测到 GNU tar 时追加，不能无脑加。
 */
const TAR_FORCE_LOCAL = (() => {
  if (TAR_CMD === null) return false;
  try {
    return /gnu tar/i.test(execFileSync(TAR_CMD, ["--version"], { encoding: "utf8" }));
  } catch {
    return false;
  }
})();

const TAR_AVAILABLE = TAR_CMD !== null;

/** 拼 tar 的参数：GNU tar 场景前置 --force-local。 */
function tarArgs(args: string[]): string[] {
  return TAR_FORCE_LOCAL ? ["--force-local", ...args] : args;
}

describe("crc32", () => {
  it("空 buffer 是 0", () => {
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("\"123456789\" 是标准校验值 0xCBF43926", () => {
    expect(crc32(ENCODER.encode("123456789"))).toBe(0xcbf43926);
  });

  it("返回无符号 32 位，不是负数", () => {
    const value = crc32(ENCODER.encode("hibot"));
    expect(value).toBeGreaterThan(0);
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeLessThanOrEqual(0xffffffff);
  });
});

describe("createZip", () => {
  const entries = [
    { name: "README.txt", data: ENCODER.encode("你好，HiBot") },
    { name: "logs/main.log", data: ENCODER.encode("{\"level\":\"info\"}\n") },
  ];

  it("EOCD 在末尾，文件数与中央目录项数与 entries 一致", () => {
    const zip = createZip(entries);
    const eocd = zip.byteLength - 22;
    expect(readU32(zip, eocd)).toBe(0x06054b50);
    expect(readU16(zip, eocd + 8)).toBe(entries.length);
    expect(readU16(zip, eocd + 10)).toBe(entries.length);

    const centralOffset = readU32(zip, eocd + 16);
    const centralSize = readU32(zip, eocd + 12);
    expect(centralOffset + centralSize).toBe(eocd);
    expect(readU32(zip, centralOffset)).toBe(0x02014b50);
  });

  it("本地头带 UTF-8 标记位：中文名在解压端不会变成乱码", () => {
    const zip = createZip(entries);
    expect(readU32(zip, 0)).toBe(0x04034b50);
    const flags = readU16(zip, 6);
    expect(flags & 0x0800).toBe(0x0800);
  });

  it("同样的输入产出同样的字节（时间戳固定，出包可复现）", () => {
    const first = createZip(entries);
    const second = createZip(entries);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
  });

  it.skipIf(!TAR_AVAILABLE)("能被系统 tar 列出并解出原内容", () => {
    const tar = TAR_CMD!;
    const dir = mkdtempSync(join(tmpdir(), "hibot-zip-"));
    try {
      const zipPath = join(dir, "diag.zip");
      writeFileSync(zipPath, createZip(entries));

      const listed = execFileSync(tar, tarArgs(["-tf", zipPath]), { encoding: "utf8" });
      expect(listed).toContain("README.txt");
      expect(listed).toContain("logs/main.log");

      const outDir = join(dir, "out");
      mkdirSync(outDir);
      execFileSync(tar, tarArgs(["-xf", zipPath, "-C", outDir]));
      expect(readFileSync(join(outDir, "README.txt"), "utf8")).toBe("你好，HiBot");
      expect(readFileSync(join(outDir, "logs", "main.log"), "utf8")).toBe("{\"level\":\"info\"}\n");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});

describe("redactHome", () => {
  it("Windows 家目录折叠成 %USERPROFILE%，目录结构保留", () => {
    expect(redactHome("C:\\Users\\admin\\.hibot")).toBe("%USERPROFILE%\\.hibot");
    expect(redactHome("C:/Users/admin/.hibot/logs")).toBe("%USERPROFILE%/.hibot/logs");
  });

  it("POSIX 家目录折叠成 ~", () => {
    expect(redactHome("/home/alice/.hibot")).toBe("~/.hibot");
    expect(redactHome("/Users/alice/.hibot/logs")).toBe("~/.hibot/logs");
  });

  it("不在家目录下的路径原样保留", () => {
    expect(redactHome("D:\\HiBotData")).toBe("D:\\HiBotData");
  });
});

describe("tailText", () => {
  it("不超上限时原样返回", () => {
    const text = "第一行\n第二行\n";
    expect(DECODER.decode(tailText(text, 1024))).toBe(text);
  });

  it("超上限时留尾部，并从完整的一行开始", () => {
    const line = `${"x".repeat(99)}\n`;
    const bytes = tailText(line.repeat(20_000), 1024);
    expect(bytes.byteLength).toBeLessThanOrEqual(1024);
    const text = DECODER.decode(bytes);
    // 头部不能是半行：在 100 字节一行、截到 1024 附近时，起点必须落在行首
    expect(text.startsWith("x".repeat(99))).toBe(true);
    expect(text.endsWith("\n")).toBe(true);
  });
});

describe("redactConfigText", () => {
  it("密钥字段换成 ***，其它字段保留", () => {
    const text = redactConfigText(
      JSON.stringify({ providers: [{ id: "default", baseURL: "https://gw.example.com", apiKey: "sk-abcdefghijklmnop" }] }),
    );
    const parsed = JSON.parse(text) as { providers: Array<Record<string, unknown>> };
    expect(parsed.providers[0]?.["apiKey"]).toBe("***");
    // 自定义端点要留着：排障需要知道请求打到了哪个网关
    expect(parsed.providers[0]?.["baseURL"]).toBe("https://gw.example.com");
  });

  it("坏 JSON 原样返回（读不出来的配置本身就是线索）", () => {
    expect(redactConfigText("{ 半截")).toBe("{ 半截");
  });
});

describe("diagnosticsFileName", () => {
  it("按本地时间拼成 hibot-diag-日期-时间.zip", () => {
    const now = new Date(2026, 10, 27, 19, 45, 5).getTime();
    expect(diagnosticsFileName(now)).toBe("hibot-diag-20261127-194505.zip");
  });
});

describe("buildDiagnostics", () => {
  it("正常包：清单齐全，README 明确说不含密钥与对话内容", async () => {
    const { entries } = await buildDiagnostics(makeDeps());
    const names = entries.map((entry) => entry.name);
    expect(names).toEqual([
      "README.txt",
      "meta.json",
      "logs/main.log",
      "stats.json",
      "NOT-included.txt",
    ]);
    const readme = entryText(entries, "README.txt");
    expect(readme).toContain("不含密钥与对话内容");
    expect(readme).toContain("HiBot 诊断包");
    expect(entryText(entries, "NOT-included.txt")).toContain("secrets/");
  });

  it("meta.json 的数据目录脱敏成 %USERPROFILE%，但不丢目录结构", async () => {
    const { entries } = await buildDiagnostics(makeDeps());
    const meta = JSON.parse(entryText(entries, "meta.json")) as {
      dataDir: string;
      runtime: { electron: string | null; os: string };
      health: { dbVersion: number };
    };
    expect(meta.dataDir).toBe("%USERPROFILE%\\.hibot");
    expect(meta.dataDir).not.toContain("admin");
    expect(meta.runtime.os).toBe("win32");
    expect(meta.runtime.electron).toBe("33.0.0");
    // 健康检查原样进包：用户报了问题，第一件事是看宿主自认为健康不健康
    expect(meta.health.dbVersion).toBe(24);
  });

  it("配置只在存在时才带，且先脱敏", async () => {
    const deps = makeDeps();
    const fs = makeFakeFs({
      [join(LOG_DIR, "main.log")]: "x\n",
      [join(DATA_DIR, "update.json")]: JSON.stringify({ feedUrl: "https://up.example.com", channel: "stable" }),
      [join(DATA_DIR, "budget.json")]: JSON.stringify({ limits: { dailyUsd: 5 }, token: "should-be-masked" }),
    });
    const { entries } = await buildDiagnostics({
      ...deps,
      readTextFile: (path) => fs.readTextFile(path),
      listDir: (dir) => fs.listDir(dir),
    });
    const names = entries.map((entry) => entry.name);
    expect(names).toContain("config/update.json");
    expect(names).toContain("config/budget.json");
    // 个人版没有 policy.json，包里就不该出现一个空壳
    expect(names).not.toContain("config/policy.json");
    const budget = JSON.parse(entryText(entries, "config/budget.json")) as Record<string, unknown>;
    expect(budget["token"]).toBe("***");
  });

  it("日志目录不存在时不报错，只是少了 logs/", async () => {
    const deps = makeDeps();
    const bundle = await buildDiagnostics({ ...deps, listDir: () => [] });
    expect(bundle.blocked).toBeUndefined();
    expect(bundle.entries.some((entry) => entry.name.startsWith("logs/"))).toBe(false);
    // 少了日志也仍然是一份完整的包（README/meta/stats 都在）
    expect(bundle.entries.map((entry) => entry.name)).toContain("README.txt");
  });

  it("日志被轮转掉（列出来了但读不到）也不报错", async () => {
    const deps = makeDeps();
    const bundle = await buildDiagnostics({ ...deps, readTextFile: () => null });
    expect(bundle.blocked).toBeUndefined();
    expect(bundle.entries.some((entry) => entry.name.startsWith("logs/"))).toBe(false);
  });

  it("只带最近的 3 份日志，且每份截断到 1MB", async () => {
    const deps = makeDeps();
    const big = `${"y".repeat(99)}\n`.repeat(20_000);
    const files: Record<string, string> = {};
    for (let index = 0; index < 5; index += 1) {
      files[join(LOG_DIR, `main.${index}.log`)] = index === 2 ? big : `log ${index}\n`;
    }
    const fs = makeFakeFs(files);
    for (let index = 0; index < 5; index += 1) {
      // main.4.log 最新：如果实现按文件名字排序，取到的会是 main.0~2，这条断言就会失败
      fs.setMtime(join(LOG_DIR, `main.${index}.log`), 1000 + index);
    }
    const { entries } = await buildDiagnostics({
      ...deps,
      readTextFile: (path) => fs.readTextFile(path),
      listDir: (dir) => fs.listDir(dir),
    });
    const logNames = entries.map((entry) => entry.name).filter((name) => name.startsWith("logs/"));
    expect(logNames).toEqual(["logs/main.4.log", "logs/main.3.log", "logs/main.2.log"]);
    for (const entry of entries) {
      if (entry.name.startsWith("logs/")) expect(entry.data.byteLength).toBeLessThanOrEqual(LOG_ENTRY_MAX_BYTES);
    }
  });

  it("子进程日志再多，也挤不掉宿主的 main.log", async () => {
    const files: Record<string, string> = {};
    for (const name of ["main.log", "exec-1.log", "exec-2.log", "exec-3.log"]) {
      files[join(LOG_DIR, name)] = `${name}\n`;
    }
    const fs = makeFakeFs(files);
    // main.log 是最旧的一份：只按 mtime 排的话它会被三个 exec 日志挤出去
    fs.setMtime(join(LOG_DIR, "main.log"), 100);
    ["exec-1.log", "exec-2.log", "exec-3.log"].forEach((name, index) => fs.setMtime(join(LOG_DIR, name), 200 + index));

    const { entries } = await buildDiagnostics({
      ...makeDeps(),
      readTextFile: (path) => fs.readTextFile(path),
      listDir: (dir) => fs.listDir(dir),
    });
    const logNames = entries.map((entry) => entry.name).filter((name) => name.startsWith("logs/"));
    expect(logNames[0]).toBe("logs/main.log");
    expect(logNames).toEqual(["logs/main.log", "logs/exec-3.log", "logs/exec-2.log"]);
  });

  it("统计读不到数据库时，stats.json 里如实写读不到，而不是少一个文件", async () => {
    const { entries } = await buildDiagnostics(makeDeps({ dbStats: () => null }));
    const stats = JSON.parse(entryText(entries, "stats.json")) as { error?: string; tables?: DbStats["tables"] };
    expect(stats.error).toBeTruthy();
    expect(stats.tables).toBeUndefined();
  });

  it("stats.json 只有表名与行数，没有任何内容字段", async () => {
    const { entries } = await buildDiagnostics(makeDeps());
    const stats = JSON.parse(entryText(entries, "stats.json")) as { schemaVersion: number; tables: Record<string, number> };
    expect(stats.schemaVersion).toBe(24);
    expect(stats.tables).toEqual({ sessions: 3, messages: 42 });
  });
});

describe("密钥扫描", () => {
  const FAKE_KEY = `sk-${"A1b2C3d4E5f6G7h8I9j0"}`;

  it("日志里出现假 key → 整包作废，且错误信息里不含那把 key", async () => {
    const deps = makeDeps();
    const fs = makeFakeFs({
      [join(LOG_DIR, "main.log")]: `{"level":"info","msg":"请求头 sk-xxx"}\n{"level":"error","msg":"bad key ${FAKE_KEY}"}\n`,
    });
    const bundle = await buildDiagnostics({
      ...deps,
      readTextFile: (path) => fs.readTextFile(path),
      listDir: (dir) => fs.listDir(dir),
    });
    expect(bundle.entries).toEqual([]);
    expect(bundle.blocked).toBeDefined();
    const hit = bundle.blocked;
    if (hit === undefined) throw new Error("应当命中");
    expect(hit.file).toBe("logs/main.log");
    expect(hit.line).toBe(2);
    expect(hit.rule).toContain("sk-");
    // 关键断言：报错信息自己不能成为泄漏渠道
    expect(JSON.stringify(hit)).not.toContain(FAKE_KEY);
    expect(describeSecretHit(hit)).not.toContain(FAKE_KEY);
  });

  it("Bearer 头与 api_key 赋值都算命中", async () => {
    const bearer = makeFakeFs({ [join(LOG_DIR, "main.log")]: "Authorization: Bearer abcdefghijklmnopqrstuvwx\n" });
    const first = await buildDiagnostics({
      ...makeDeps(),
      readTextFile: (path) => bearer.readTextFile(path),
      listDir: (dir) => bearer.listDir(dir),
    });
    expect(first.blocked?.rule).toContain("Bearer");

    const apiKey = makeFakeFs({ [join(DATA_DIR, "update.json")]: '{"api_key": "abcdefghijklmnopqrst"}' });
    const second = await buildDiagnostics({
      ...makeDeps(),
      readTextFile: (path) => apiKey.readTextFile(path),
      listDir: (dir) => apiKey.listDir(dir),
    });
    // 配置里的 api_key 会先被字段名脱敏成 ***，所以这里扫的是"没被规则覆盖到的位置"；
    // 脱敏能兜住就不该误报——这正是不用"一律拒绝"的原因
    expect(second.blocked).toBeUndefined();
  });

  it("普通日志（risk-based 之类）不误报", async () => {
    const deps = makeDeps();
    const fs = makeFakeFs({
      [join(LOG_DIR, "main.log")]: '{"msg":"risk-based 规则命中，sk- 只是文档里的前缀"}\n',
    });
    const bundle = await buildDiagnostics({
      ...deps,
      readTextFile: (path) => fs.readTextFile(path),
      listDir: (dir) => fs.listDir(dir),
    });
    expect(bundle.blocked).toBeUndefined();
  });
});


describe("GET /v1/diagnostics", () => {
  it("返回 zip 附件、不缓存、文件名带时间戳", async () => {
    const host = makeHost();
    const response = await host.app.request("/v1/diagnostics", { headers: auth });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="hibot-diag-\d{8}-\d{6}\.zip"$/);

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(100);
    // EOCD 收尾：解压工具靠它找中央目录
    expect(readU32(bytes, bytes.byteLength - 22)).toBe(0x06054b50);
  });

  it("日志里有疑似密钥 → 400 + 中文原因，且响应体不泄漏密钥本身", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-diag-"));
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    const fakeKey = `sk-${"Z9y8X7w6V5u4T3s2R1q0"}`;
    writeFileSync(join(dataDir, "logs", "main.log"), `{"level":"error","msg":"${fakeKey}"}\n`, "utf8");

    const host = makeHost({ dataDir });
    const response = await host.app.request("/v1/diagnostics", { headers: auth });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { detail: string; code: string };
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.detail).toContain("疑似密钥");
    expect(body.detail).toContain("logs/main.log");
    expect(body.detail).toContain("第 1 行");
    expect(JSON.stringify(body)).not.toContain(fakeKey);
  });

  it("没有令牌不放行（诊断包里全是本机信息）", async () => {
    const host = makeHost();
    const response = await host.app.request("/v1/diagnostics");
    expect(response.status).toBe(401);
  });
});

describe("readTableStats", () => {
  it("真实库能数出每张表的行数与 schema 版本，且不列 SQLite 自己的表", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-stats-"));
    const db = openDb(join(dir, "hibot.db"));
    migrate(db, defaultMigrationsDir());
    // 触发 FTS 建表：不建的话「影子表被排除」这条断言会平凡通过
    createMessagesRepo(db).searchMode();
    // 迁移已经种过一只默认 Bot，这里再插一只，断言才数得出"确实按行数算"
    db.exec("INSERT INTO agents (id, name, created_at, updated_at) VALUES ('probe', '探针', 1, 1)");
    // 宿主握着写连接时另开一个连接来数——这正是生产路径的样子
    const stats = readTableStats(dir);
    db.close();

    expect(stats).not.toBeNull();
    expect(stats?.schemaVersion).toBeGreaterThan(0);
    expect(stats?.tables["agents"]).toBe(2);
    const tableNames = Object.keys(stats?.tables ?? {});
    if (tableNames.includes("message_search")) {
      // FTS5 的影子表（_data/_idx/_content/_docsize/_config）与虚表重复，不该出现在包里
      expect(tableNames.some((name) => name.startsWith("message_search_"))).toBe(false);
    }
    expect(stats?.tables["messages"]).toBe(0);
    expect(Object.keys(stats?.tables ?? {}).some((name) => name.startsWith("sqlite_"))).toBe(false);
  });

  it("数据目录里没有库文件时返回 null，且不会顺手建一个空库", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-stats-"));
    expect(readTableStats(dir)).toBeNull();
    expect(existsSync(join(dir, "hibot.db"))).toBe(false);
  });
});