import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createMessagesRepo } from "../src/messages.js";
import { createSessionsRepo } from "../src/sessions.js";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";

/**
 * seq / ordinal 的分配必须是一条 SQL 内的原子操作。
 *
 * 单进程里 append 是同步函数，读 MAX 与 INSERT 之间没有 await 点，本来就不会撞号。
 * 但 ADR-0012 允许多窗口，dev:host CLI 也可能和桌面端共用同一个库文件。真跨进程时
 * "先读 MAX 再写"会读到同一个值，撞上 UNIQUE(session_id, seq)，症状是群聊里偶尔 500。
 *
 * 这里用真实子进程复现那个形状：多个进程同时调仓库自己的 append 往同一个会话写。
 * 子进程加载的是构建产物（dist），因为 node 不能直接跑带 .js 后缀的 TS import——
 * 与 host 的测试同一个约定：跑之前先 pnpm build。
 */

const distEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/index.mjs");

/** 一个只做"调仓库 append 往同一个会话插消息"的 worker。 */
function writeWorker(dir: string): string {
  const path = join(dir, "worker.mjs");
  writeFileSync(
    path,
    // Windows 上 ESM 的 import 只认 file:// URL，裸盘符路径会报 ERR_UNSUPPORTED_ESM_URL_SCHEME
    `import { DatabaseSync } from "node:sqlite";
import { createMessagesRepo } from ${JSON.stringify(pathToFileURL(distEntry).href)};
const [dbPath, sessionId, count] = process.argv.slice(2);
// 这里刻意不走 openDb：它切 WAL 需要独占锁，四个进程同时启动时会在**开库**阶段
// 撞 "database is locked"，那是另一个问题，会把本用例变成随机红。
// 先把 busy_timeout 设好再开库，本用例只关心 append 的 seq 分配是否原子。
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA journal_mode = WAL");
const messages = createMessagesRepo(db);
let conflicts = 0;
for (let i = 0; i < Number(count); i += 1) {
  try {
    messages.append({ sessionId, role: "user" });
  } catch (error) {
    // 撞号在旧实现里表现为 UNIQUE(session_id, seq) 约束失败
    if (String(error?.message ?? error).includes("UNIQUE")) conflicts += 1;
    else throw error;
  }
}
console.log(JSON.stringify({ conflicts }));
db.close();
`,
    "utf8",
  );
  return path;
}

/** 真并发：四个子进程各自启动，靠 SQLite 的 busy_timeout 排队。 */
function runWorker(workerPath: string, dbPath: string, sessionId: string, count: number): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [workerPath, dbPath, sessionId, String(count)],
      { encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(new Error(`worker 失败：${error.message}`));
          return;
        }
        const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { conflicts?: number };
        resolvePromise(parsed.conflicts ?? 0);
      },
    );
  });
}

describe("seq 分配必须原子", () => {
  it("单进程连续 append：seq 从 1 递增，不跳号", () => {
    const db = openDb(":memory:");
    migrate(db, defaultMigrationsDir());
    const sessionId = createSessionsRepo(db).create({ agentId: "default" }).id;
    const messages = createMessagesRepo(db);
    expect([1, 2, 3].map(() => messages.append({ sessionId, role: "user" }).message.seq)).toEqual([1, 2, 3]);
    // 另一个会话各自从 1 开始
    const other = createSessionsRepo(db).create({ agentId: "default" }).id;
    expect(messages.append({ sessionId: other, role: "user" }).message.seq).toBe(1);
    db.close();
  });

  it("四个进程同时调 append 写同一个会话：seq 不撞号，条数与最大 seq 一致", async () => {
    // 子进程加载的是 dist；dist 不存在说明还没构建，直接说清楚而不是悄悄跳过
    expect(existsSync(distEntry), "先跑 pnpm --filter @hibot/store build").toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "hibot-seq-"));
    const dbPath = join(dir, "hibot.db");
    const setup = openDb(dbPath);
    migrate(setup, defaultMigrationsDir());
    const sessionId = createSessionsRepo(setup).create({ agentId: "default" }).id;
    setup.close();

    const workerPath = writeWorker(dir);
    const perWorker = 150;
    const conflicts = await Promise.all(
      Array.from({ length: 4 }, () => runWorker(workerPath, dbPath, sessionId, perWorker)),
    );
    expect(conflicts, "并发 append 不该撞 UNIQUE(session_id, seq)").toEqual([0, 0, 0, 0]);

    const verify = openDb(dbPath);
    const rows = createMessagesRepo(verify).listBySession(sessionId, 10_000);
    expect(rows).toHaveLength(4 * perWorker);
    expect(new Set(rows.map((m) => m.seq)).size).toBe(4 * perWorker);
    expect(Math.max(...rows.map((m) => m.seq))).toBe(4 * perWorker);
    verify.close();
  }, 60_000);
});
