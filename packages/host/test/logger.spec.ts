import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, type Logger } from "../src/logger.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hibot-log-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** 读回 JSON Lines：能 parse 才叫合法的日志文件 */
function readLines(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function logFiles(): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".log"));
}

describe("日志落盘", () => {
  it("写一条能读回合法 JSON Lines；目录不存在会建；close 之后不再写", async () => {
    const nested = join(dir, "logs", "nested");
    const log = createLogger({ dir: nested });

    log.info("宿主启动", { event: "app.start", sessionId: "s_1" });
    log.warn("模型调用重试", { attempt: 2 });
    await log.close();
    log.info("关闭之后不该落盘");

    const rows = readLines(join(nested, "main.log"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ level: "info", msg: "宿主启动", event: "app.start", sessionId: "s_1" });
    expect(rows[1]).toMatchObject({ level: "warn", attempt: 2 });
    // pino 默认带时间戳：没有时间戳的日志没法用来排障
    expect(typeof rows[0]?.time).toBe("number");
  });

  it("默认 level 是 info，debug 不落盘", async () => {
    const log = createLogger({ dir });
    log.debug("这条只在排障模式里出现");
    log.info("这条要落盘");
    await log.close();

    const rows = readLines(join(dir, "main.log"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.msg).toBe("这条要落盘");
  });
});

describe("脱敏（红线：密钥不许进磁盘）", () => {
  it("字符串里的 sk- / ghp_ / xoxb- / AKIA token 被替换成头 3 位 + *** + 尾 4 位", async () => {
    const sk = "sk-e2edummykeydonotuse0123456789012345";
    const ghp = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
    const slack = "xoxb-123456789012-abcdefghijklmnopqrstuvwx";
    const aws = "AKIAIOSFODNN7EXAMPLE";

    const log = createLogger({ dir });
    log.info("调用模型", {
      keyA: sk,
      nested: { text: `用 ${ghp} 拉代码` },
      list: [slack, { deep: aws }],
    });
    // 消息正文和字段一样是自由文本，同样会被写进磁盘
    log.warn(`token ${ghp} 快过期了`);
    await log.close();

    const raw = readFileSync(join(dir, "main.log"), "utf8");
    for (const secret of [sk, ghp, slack, aws]) {
      expect(raw, "日志文件里不许出现完整密钥").not.toContain(secret);
    }
    // 仍保留可识别的头尾：排障时要能说清"是哪一把"
    expect(raw).toContain("sk-***");
    expect(raw).toContain("ghp***");
    expect(raw).toContain("xox***");
    expect(raw).toContain("AKI***");
    expect(raw).toContain(sk.slice(-4));
  });

  it("Authorization 头整段抹掉，敏感字段名的值直接是 ***", async () => {
    const bearer = "sk-e2edummykeydonotuse0123456789012345";
    const log = createLogger({ dir });
    log.info("请求上游", {
      note: `Authorization: Bearer ${bearer}`,
      authorization: "Bearer abcdefghijklmnop",
      apiKey: "whatever-value",
      api_key: "another-raw-value",
      token: "t-123456",
      password: "hunter2",
      headers: { authorization: "Bearer zzzzzzzz" },
    });
    // 子 logger 的 bindings 最容易漏洗：它们每行都会被带上
    log.child({ apiKey: "child-secret-value", sessionId: "s_1" }).info("子 logger 也要干净");
    await log.close();

    const raw = readFileSync(join(dir, "main.log"), "utf8");
    for (const leak of [bearer, "abcdefghijklmnop", "whatever-value", "another-raw-value", "t-123456", "hunter2", "zzzzzzzz", "child-secret-value"]) {
      expect(raw, `不应出现 ${leak}`).not.toContain(leak);
    }
    expect(raw).toContain("Bearer ***");
    expect(raw).toContain('"apiKey":"***"');
    expect(raw).toContain('"api_key":"***"');
    expect(raw).toContain('"authorization":"***"');
    expect(raw).toContain('"token":"***"');
    expect(raw).toContain('"password":"***"');
  });

  it("错误堆栈里的 token 也要洗掉", async () => {
    const secret = "sk-e2edummykeydonotuse0123456789012345";
    const log = createLogger({ dir });
    log.error("上游失败", { err: new Error(`connect failed url=https://api.example.com?key=${secret}`) });
    await log.close();

    const raw = readFileSync(join(dir, "main.log"), "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).toContain("上游失败");
  });
});

describe("路径折叠", () => {
  it("Windows / macOS / Linux 的家目录都折叠成 ~/，不暴露用户名", async () => {
    const log = createLogger({ dir });
    log.info("读文件", {
      win: "C:\\Users\\张三\\Documents\\a.txt",
      mac: "/Users/alice/project/.env",
      linux: "/home/bob/notes.md",
    });
    await log.close();

    const raw = readFileSync(join(dir, "main.log"), "utf8");
    expect(raw).not.toContain("张三");
    expect(raw).not.toContain("alice");
    expect(raw).not.toContain("bob");
    expect(raw).not.toContain("Users");
    expect(raw).not.toContain("C:");

    // 只折叠家目录这一段；Windows 路径后续的分隔符保持原样，日志里仍然读得懂
    const row = readLines(join(dir, "main.log"))[0];
    expect(row?.win).toBe("~/Documents\\a.txt");
    expect(row?.mac).toBe("~/project/.env");
    expect(row?.linux).toBe("~/notes.md");
  });
});

describe("轮转与保留期", () => {
  it("超过 maxBytes 就轮转，归档不超过 main.4.log，且没有半行", async () => {
    const maxBytes = 300;
    const log = createLogger({ dir, maxBytes });
    for (let index = 1; index <= 40; index += 1) log.info(`msg-${index}`);
    await log.close();

    const files = logFiles();
    expect(files.length).toBeLessThanOrEqual(5);
    expect(files).toContain("main.1.log");
    expect(files).toContain("main.4.log");
    // 每个归档都必须是完整的行，轮转不能把一行切开
    for (const name of files) {
      expect(readLines(join(dir, name)).length).toBeGreaterThan(0);
    }
    expect(statSync(join(dir, "main.1.log")).size).toBeLessThanOrEqual(maxBytes);
    // 最新一条一定还在当前文件里：轮转只该丢最旧的
    const tail = readLines(join(dir, "main.log"));
    expect(JSON.stringify(tail.at(-1))).toContain("msg-40");
  });

  it("启动时删掉 mtime 超过 keepDays 的 *.log，没超期的留着", async () => {
    const expired = join(dir, "old.log");
    const fresh = join(dir, "fresh.log");
    writeFileSync(expired, "{}\n");
    writeFileSync(fresh, "{}\n");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(expired, eightDaysAgo, eightDaysAgo);

    const log = createLogger({ dir });
    log.info("启动");
    await log.close();

    expect(existsSync(expired)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(dir, "main.log"))).toBe(true);
  });
});

describe("写盘失败", () => {
  it("落盘写不进去时降级到 stderr，只提示一次，且不向调用方抛错", async () => {
    // 把 main.log 占成一个目录：appendFileSync 必然失败（模拟磁盘/权限问题）
    mkdirSync(join(dir, "main.log"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const log: Logger = createLogger({ dir });
    expect(() => log.info("崩溃前最后一行", { a: 1 })).not.toThrow();
    expect(() => log.warn("第二行还在继续写")).not.toThrow();
    await log.close();

    const output = stderr.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("日志写入失败");
    expect(output).toContain("崩溃前最后一行");
    expect(output).toContain("第二行还在继续写");
    // 降级只说一次，不能每行都刷屏
    expect(output.match(/日志写入失败/g) ?? []).toHaveLength(1);
  });
});
