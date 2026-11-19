import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMessagesRepo,
  createSessionsRepo,
  defaultMigrationsDir,
  migrate,
  openDb,
  type Db,
} from "@hibot/store";
import { describe, expect, it } from "vitest";
import { startHost, warmUpSearchIndex } from "../src/index.js";

/**
 * 存量回填的启动预热（宿主这一侧）。
 *
 * 要守住的是两件互相冲突的事同时成立：
 * 1. 升级后那 10 万条存量会在宿主起来之后**自己**刷进搜索索引（不靠用户搜一次）；
 * 2. 这件闲活绝不能挡住启动、也不能在失败时把应用拖下水——
 *    回填没跑完/跑挂了，搜索必须退回 LIKE 照常干活（见 store 的 messages.search）。
 */

/** 灌 n 条存量正文（升级时就躺在库里的东西），直接写 SQL：测的是回填，不是 append */
function seedMessages(
  db: Db,
  sessionId: string,
  count: number,
  content: (index: number) => string,
): void {
  const insertMessage = db.prepare(
    "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at, completed_at) VALUES (?, ?, 'user', ?, NULL, NULL, ?, NULL)",
  );
  const insertPart = db.prepare(
    "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
  );
  db.exec("BEGIN");
  try {
    for (let index = 0; index < count; index += 1) {
      const at = 1_700_000_000_000 + index;
      insertMessage.run(`seed-${index}`, sessionId, index + 1, at);
      insertPart.run(`seed-part-${index}`, `seed-${index}`, content(index), at);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 轮询到条件成立（回填是异步的，测试只能等它自己往前跑） */
async function waitFor(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等不到：${what}`);
}

describe("启动后的搜索索引预热", () => {
  it("回填会自己跑完；跑的过程中搜索照常命中（LIKE 兜底），跑完结果不变", async () => {
    const db = openDb(":memory:");
    migrate(db, defaultMigrationsDir());
    const session = createSessionsRepo(db).create({ agentId: "a", title: "预热" });
    const messages = createMessagesRepo(db);
    // 3000 条里只有 3 条含关键词：丢一条就会被这条用例抓住
    seedMessages(db, session.id, 3000, (index) =>
      index % 1000 === 7 ? `第 ${index} 条：今天中午吃的是牛肉汉堡` : `第 ${index} 条：下午三点开评审会`,
    );
    // 排好序再比：两边的顺序没有约定，集合相同才是要的
    const expected = ["seed-7", "seed-1007", "seed-2007"].toSorted();

    // 队列里攒着 3000 条存量，一行都还没刷：pending
    expect(messages.indexState()).toEqual({ mode: "fts5", warmup: "pending" });

    const warnings: string[] = [];
    const warmup = warmUpSearchIndex({
      messages,
      logger: { warn: (message) => warnings.push(message) },
    });

    // 预热第一件事是让出事件循环，所以此刻它一行都还没刷：状态仍是 pending。
    // 也就是"宿主刚起来、用户马上就搜"的真实场景——这时索引是残缺的
    expect(messages.indexState().warmup).toBe("pending");
    const duringBackfill = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(duringBackfill.map((hit) => hit.messageId).toSorted()).toEqual(expected);

    await waitFor(() => messages.indexState().warmup === "done", 15_000, "回填跑完");
    await warmup;

    expect(warnings).toEqual([]);
    expect(messages.indexState()).toEqual({ mode: "fts5", warmup: "done" });
    // 换的是查的路，不是结果：两条路的集合必须一模一样
    const afterBackfill = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(afterBackfill.map((hit) => hit.messageId).toSorted()).toEqual(expected);
    db.close();
  }, 30_000);

  it("回填抛错只记一条 warn，不把异常抛给调用方", async () => {
    const warnings: string[] = [];
    const failing = {
      messages: {
        syncSearchIndex(): { done: boolean; remaining: number } {
          throw new Error("队列表坏了");
        },
      },
      logger: { warn: (message: string) => warnings.push(message) },
    };

    await expect(warmUpSearchIndex(failing)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("预热");
  });

  it("回填失败时启动仍然成功：宿主照常起来，搜索退回 LIKE 仍然命中", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-search-warmup-"));
    /*
     * 先做一个"回填注定失败"的库：队列表缺了 part_rowid 列（半迁移的坏库）。
     * 用真库而不是桩，是为了让 startHost 走真实路径——报错发生在它内部的预热里，
     * 而不是测试自己调的那个函数里。
     */
    const seedDb = openDb(join(dataDir, "hibot.db"));
    migrate(seedDb, defaultMigrationsDir());
    const session = createSessionsRepo(seedDb).create({ agentId: "default", title: "坏库" });
    const seeded = createMessagesRepo(seedDb);
    const message = seeded.append({ sessionId: session.id, role: "user" }).message;
    seeded.appendPart({ messageId: message.id, kind: "text", content: "坏库里的牛肉汉堡" });
    seedDb.exec("DROP TRIGGER IF EXISTS trg_message_search_ai");
    seedDb.exec("DROP TRIGGER IF EXISTS trg_message_search_au");
    seedDb.exec("DROP TRIGGER IF EXISTS trg_message_search_ad");
    seedDb.exec("DROP TABLE message_search_queue");
    seedDb.exec("CREATE TABLE message_search_queue (something_else INTEGER PRIMARY KEY)");
    // 必须留一行：只改列名的话 SELECT COUNT(*) 照样成功，回填会以为"队列已空"而跳过，
    // 于是搜索拿到一个空索引、静默返回"没找到"。有行才会真的走到按 part_rowid 取行那一步并抛错
    seedDb.exec("INSERT INTO message_search_queue (something_else) VALUES (1)");
    seedDb.close();

    const host = await startHost({ dataDir, token: "warmup-token", logLevel: "silent" });
    try {
      // 回填在预热里抛了错，但宿主已经起来了：健康检查照常
      const health = await fetch(`${host.origin}/v1/health`);
      expect(health.status).toBe(200);
      // 搜索也没被打成 500：sync 的异常被吞成 LIKE 兜底，结果一条不少
      const res = await fetch(
        `${host.origin}/v1/search?q=${encodeURIComponent("汉堡")}&agentId=default`,
        { headers: { authorization: "Bearer warmup-token" } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { hits: Array<{ messageId: string }> };
      expect(body.hits.map((hit) => hit.messageId)).toEqual([message.id]);
    } finally {
      await host.close();
    }
  }, 60_000);
});
