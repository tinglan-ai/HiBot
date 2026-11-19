import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fts5Available, openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir, migrate } from "../src/index.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSearchIndex, makeSnippet, planMatch, toIndexText } from "../src/search.js";
import { createSessionsRepo } from "../src/sessions.js";

/**
 * 搜索索引的测试都在真实临时库上跑（不是 :memory:）。
 *
 * 要验的东西有一半在 SQLite 里：触发器有没有登记、虚表刷没刷、查询计划走不走索引。
 * 内存库会把这些假装得比实际更容易（页缓存全是热的）。
 */
function freshDb(): { db: Db; messages: ReturnType<typeof createMessagesRepo>; sessionId: string } {
  const dir = mkdtempSync(join(tmpdir(), "hibot-store-search-"));
  const db = openDb(join(dir, "hibot.db"));
  migrate(db, defaultMigrationsDir());
  const sessions = createSessionsRepo(db);
  const session = sessions.create({ agentId: "a", title: "测试会话" });
  return { db, messages: createMessagesRepo(db), sessionId: session.id };
}

/**
 * 快速灌 n 条正文（一条消息一个 text 片段）。
 *
 * 走的是直接 SQL 而不是 repo.append：这里要造的是"升级时就躺在库里的存量"，
 * 每条一个事务在 3000 条上要几秒，测的是回填不是 append。触发器照样会登记 rowid。
 */
function seedParts(
  db: Db,
  sessionId: string,
  count: number,
  content?: (index: number) => string,
): string[] {
  const ids: string[] = [];
  const insertMessage = db.prepare(
    "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at, completed_at) VALUES (?, ?, 'user', ?, NULL, NULL, ?, NULL)",
  );
  const insertPart = db.prepare(
    "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
  );
  db.exec("BEGIN");
  try {
    for (let index = 0; index < count; index += 1) {
      const messageId = `seed-${index}`;
      const at = 1_700_000_000_000 + index;
      insertMessage.run(messageId, sessionId, index + 1, at);
      insertPart.run(`seed-part-${index}`, messageId, content?.(index) ?? `第 ${index} 条：今天下午开评审会`, at);
      ids.push(messageId);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return ids;
}

/** 数一个数（队列剩几行、索引里有几行） */
function countOf(db: Db, sql: string): number {
  const row = db.prepare(sql).get() as { n?: number } | undefined;
  return row?.n ?? 0;
}

describe("查询表达式（用户输入不进 FTS 语法）", () => {
  it("引号、星号、括号、减号、OR/AND 都被拆成短语，不会变成语法", () => {
    // 中文：标点当分隔符 → 每个词拆单字短语，词间 AND
    expect(planMatch('它说"你好"')?.match).toBe('"它 说" AND "你 好"');
    // 英文/符号：符号当分隔符；OR 当普通词，不会被当成操作符
    expect(planMatch("OR")?.match).toBe('"o r"');
    expect(planMatch("a*b(c)-d")?.match).toBe('"a" AND "b" AND "c" AND "d"');
    expect(planMatch('-"unbalanced')?.match).toBe('"u n b a l a n c e d"');
    expect(planMatch("会议 纪要")?.match).toBe('"会 议" AND "纪 要"');
    // 大小写口径与索引一致
    expect(planMatch("Budget")?.match).toBe('"b u d g e t"');
  });

  it("整句都是标点：不构造表达式，让调用方退回 LIKE", () => {
    expect(planMatch("%")).toBeNull();
    expect(planMatch("、、")).toBeNull();
    expect(planMatch("   ")).toBeNull();
    expect(planMatch("\\")).toBeNull();
  });

  it("索引文本按字切开（中文按字切、标点当分隔符）", () => {
    expect(toIndexText("牛肉汉堡")).toBe("牛 肉 汉 堡");
    expect(toIndexText('它说"你好"')).toBe("它 说 你 好");
    expect(toIndexText("Hello, 世界！")).toBe("h e l l o 世 界");
  });
});

describe("片段与高亮", () => {
  it("区间按码点给，切出来的就是关键词本身", () => {
    const { snippet, highlightRanges } = makeSnippet("今天中午的牛肉汉堡真好吃", ["汉堡"]);
    expect(snippet).toContain("牛肉汉堡");
    const chars = Array.from(snippet);
    expect(highlightRanges).toHaveLength(1);
    const [start, end] = highlightRanges[0]!;
    expect(chars.slice(start, end).join("")).toBe("汉堡");
  });

  it("多个关键词分别标出，重叠/相邻的合成一段", () => {
    const { snippet, highlightRanges } = makeSnippet("预算表和预算会议纪要", ["预算", "预算表"]);
    const chars = Array.from(snippet);
    expect(highlightRanges.map(([s, e]) => chars.slice(s, e).join(""))).toEqual(["预算表", "预算"]);
  });

  it("片段按码点截断：emoji 不会被劈成半个代理对，区间也跟着算", () => {
    const content = "😀".repeat(60) + "预算很紧" + "🍜".repeat(60);
    const { snippet, highlightRanges } = makeSnippet(content, ["预算"]);
    // 前后都被截过：各有一个省略号
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    const chars = Array.from(snippet);
    // 半截代理对会变成 U+FFFD 之类：按码点切完再拼回去必须和原文一致
    for (const [start, end] of highlightRanges) {
      expect(chars.slice(start, end).join("")).toBe("预算");
    }
    expect(snippet).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });
});

describe("全文搜索走索引", () => {
  it("中文任意子串都能命中：搜「汉堡」找得到「牛肉汉堡」", () => {
    const { db, messages, sessionId } = freshDb();
    const hit = messages.append({ sessionId, role: "user" }).message;
    messages.appendPart({ messageId: hit.id, kind: "text", content: "今天中午吃的是牛肉汉堡" });
    const other = messages.append({ sessionId, role: "user" }).message;
    messages.appendPart({ messageId: other.id, kind: "text", content: "下午三点开评审会" });

    expect(createSearchIndex(db).mode).toBe("fts5");

    const hits = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(hits.map((h) => h.messageId)).toEqual([hit.id]);
    expect(hits[0]?.snippet).toContain("牛肉汉堡");
    // 单字也有命中（用户在找一个字的时候不该说"没找到"）
    expect(messages.search({ agentId: "a", query: "堡", limit: 20 })).toHaveLength(1);
    expect(messages.search({ agentId: "a", query: "牛肉汉堡", limit: 20 })).toHaveLength(1);
    expect(messages.search({ agentId: "a", query: "牛肉 评审", limit: 20 })).toHaveLength(0);
    db.close();
  });

  it("关键词带引号/星号/百分号：不报错，也不出现语法错误", () => {
    const { db, messages, sessionId } = freshDb();
    const quoted = messages.append({ sessionId, role: "user" }).message;
    messages.appendPart({ messageId: quoted.id, kind: "text", content: '它说"你好"，然后就走了' });
    const percent = messages.append({ sessionId, role: "user" }).message;
    messages.appendPart({ messageId: percent.id, kind: "text", content: "折扣 100%，别乱花" });

    expect(messages.search({ agentId: "a", query: '它说"你好"', limit: 20 })).toHaveLength(1);
    // 引号本身不进索引，但整句还能按字命中
    expect(messages.search({ agentId: "a", query: '"你好"', limit: 20 })).toHaveLength(1);
    // 通配符不再有 LIKE 的语义，按字面：只有那条含 100% 的消息
    expect(messages.search({ agentId: "a", query: "100%", limit: 20 })[0]?.messageId).toBe(percent.id);
    // 星号/括号/减号当分隔符
    expect(messages.search({ agentId: "a", query: "折扣-(乱花)*", limit: 20 })).toHaveLength(1);
    // 纯标点没有可检索的字 → 降级 LIKE，仍按字面命中带引号的那条
    expect(messages.search({ agentId: "a", query: '"', limit: 20 })).toHaveLength(1);
    db.close();
  });

  it("直接写进 message_parts 的正文也会进索引（导入包走的是这条路）", () => {
    const { db, messages, sessionId } = freshDb();
    // 绕开 repo，模拟 transfer/import 与老代码：触发器负责登记
    const message = messages.append({ sessionId, role: "user" }).message;
    db.prepare(
      "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
    ).run("imported-part", message.id, "从别的机器导进来的牛肉汉堡记录", Date.now());

    expect(messages.search({ agentId: "a", query: "汉堡", limit: 20 })[0]?.messageId).toBe(message.id);
    db.close();
  });

  it("改过的正文以库里的当前内容为准，删掉的不再命中", () => {
    const { db, messages, sessionId } = freshDb();
    const message = messages.append({ sessionId, role: "user" }).message;
    const part = messages.appendPart({ messageId: message.id, kind: "text", content: "" });
    messages.appendToPart(part.id, "先说牛肉汉堡");
    expect(messages.search({ agentId: "a", query: "汉堡", limit: 20 })).toHaveLength(1);

    messages.setPartContent(part.id, "改口了，说牛肉面");
    expect(messages.search({ agentId: "a", query: "汉堡", limit: 20 })).toHaveLength(0);
    expect(messages.search({ agentId: "a", query: "牛肉面", limit: 20 })).toHaveLength(1);

    // 删消息会级联删片段：触发器登记 → 索引里那一行也要跟着消失
    db.prepare("DELETE FROM messages WHERE id = ?").run(message.id);
    expect(messages.search({ agentId: "a", query: "牛肉面", limit: 20 })).toHaveLength(0);
    db.close();
  });

  it("reasoning 与工具卡不进索引", () => {
    const { db, messages, sessionId } = freshDb();
    const message = messages.append({ sessionId, role: "assistant" }).message;
    messages.appendPart({ messageId: message.id, kind: "reasoning", content: "用户很在意预算" });
    messages.appendPart({ messageId: message.id, kind: "tool_call", content: '{"toolName":"read_file","args":"预算"}' });
    expect(messages.search({ agentId: "a", query: "预算", limit: 20 })).toHaveLength(0);
    db.close();
  });
});

describe("存量回填（分批 / 可中断 / 进度）", () => {
  it("分批刷：remaining 递减、每轮有上限，最终 done 且队列被刷干净", () => {
    const { db, messages, sessionId } = freshDb();
    seedParts(db, sessionId, 3000);

    // 还没刷过：队列里有存量 → pending
    expect(messages.indexState()).toEqual({ mode: "fts5", warmup: "pending" });
    expect(countOf(db, "SELECT COUNT(*) AS n FROM message_search_queue")).toBe(3000);

    // 单批 500 行：一次调用只可能刷掉一批，剩下的留着下次（可中断）
    const remainings: number[] = [];
    let progress = messages.syncSearchIndex({ batchSize: 500, maxBatches: 1 });
    remainings.push(progress.remaining);
    expect(progress.done).toBe(false);
    expect(progress.remaining).toBe(2500);
    // 刷过之后状态是 running，不再是 pending
    expect(messages.indexState().warmup).toBe("running");

    while (!progress.done) {
      const before = progress.remaining;
      progress = messages.syncSearchIndex({ batchSize: 500, maxBatches: 1 });
      remainings.push(progress.remaining);
      // 每一轮都必须真的往前走，否则"可续"就变成了原地打转
      expect(progress.remaining).toBeLessThan(before);
    }

    expect(remainings).toEqual([2500, 2000, 1500, 1000, 500, 0]);
    expect(progress).toEqual({ done: true, remaining: 0 });
    expect(messages.indexState()).toEqual({ mode: "fts5", warmup: "done" });

    // 队列清空，索引行数与正文片段数一致（没有漏刷、也没有刷重）
    expect(countOf(db, "SELECT COUNT(*) AS n FROM message_search_queue")).toBe(0);
    expect(countOf(db, "SELECT COUNT(*) AS n FROM message_search")).toBe(3000);
    db.close();
  });

  it("一轮多批：默认上限内能一次刷完 3000 条，不必等下一轮", () => {
    const { db, messages, sessionId } = freshDb();
    seedParts(db, sessionId, 3000);
    // 默认 maxBatches 是 20（500×20 = 1 万行），3000 条一轮就该刷完
    expect(messages.syncSearchIndex()).toEqual({ done: true, remaining: 0 });
    expect(messages.indexState().warmup).toBe("done");
    db.close();
  });

  it("回填没跑完时搜索照样命中（LIKE 兜底），跑完后同一查询结果集合相同（FTS）", () => {
    const { db, messages, sessionId } = freshDb();
    // 3000 条里只有 3 条含关键词：丢一条就会被这条用例抓住
    const expected = seedParts(db, sessionId, 3000, (index) =>
      index % 1000 === 7 ? `第 ${index} 条：今天中午吃的是牛肉汉堡` : `第 ${index} 条：下午三点开评审会`,
    ).filter((_id, index) => index % 1000 === 7);

    // 故意只刷两批，队列里还剩 2000 行 —— 索引此刻是残缺的
    messages.syncSearchIndex({ batchSize: 500, maxBatches: 2 });
    expect(messages.indexState().warmup).toBe("running");

    const duringBackfill = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(duringBackfill.map((hit) => hit.messageId).toSorted()).toEqual(expected.toSorted());

    // 刷到队列空
    while (!messages.syncSearchIndex({ batchSize: 500, maxBatches: 20 }).done) {
      // 一轮最多 1 万行，这里只会循环一次；留着是为了让"刷完"这件事显式
    }
    expect(messages.indexState().warmup).toBe("done");

    const afterBackfill = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(afterBackfill.map((hit) => hit.messageId).toSorted()).toEqual(duringBackfill.map((hit) => hit.messageId).toSorted());
    // 片段结构也一样：只换了查的路，返回形状不变
    expect(afterBackfill[0]?.highlightRanges.length).toBe(1);
    expect(afterBackfill[0]?.snippet).toContain("牛肉汉堡");
    db.close();
  });

  it("同一 rowid 刷两次不会在索引里留两行（改过的正文替换旧行）", () => {
    const { db, messages, sessionId } = freshDb();
    const message = messages.append({ sessionId, role: "user" }).message;
    const part = messages.appendPart({ messageId: message.id, kind: "text", content: "先说牛肉汉堡" });
    expect(messages.syncSearchIndex()).toEqual({ done: true, remaining: 0 });

    // 改内容 → 触发器把同一个 rowid 重新登记一次
    messages.setPartContent(part.id, "改口了，说牛肉面");
    expect(countOf(db, "SELECT COUNT(*) AS n FROM message_search_queue")).toBe(1);
    expect(messages.syncSearchIndex()).toEqual({ done: true, remaining: 0 });

    const rows = countOf(
      db,
      `SELECT COUNT(*) AS n FROM message_search WHERE rowid = (SELECT rowid FROM message_parts WHERE id = '${part.id}')`,
    );
    expect(rows).toBe(1);
    // 旧内容不再命中，新内容能命中：索引里那一行是被替换了，不是并存
    expect(messages.search({ agentId: "a", query: "汉堡", limit: 20 })).toHaveLength(0);
    expect(messages.search({ agentId: "a", query: "牛肉面", limit: 20 })).toHaveLength(1);
    db.close();
  });
});

describe("没有 FTS5 的降级", () => {
  it("索引与触发器都不存在时退回 LIKE，搜索照样能用", () => {
    const { db } = freshDb();
    const sessions = createSessionsRepo(db);
    const session = sessions.create({ agentId: "a", title: "降级" });
    // 模拟"迁移里没建成索引"的库：没有队列表、没有触发器（没有 FTS5 的构建就是这样）
    db.exec("DROP TRIGGER IF EXISTS trg_message_search_ai");
    db.exec("DROP TRIGGER IF EXISTS trg_message_search_au");
    db.exec("DROP TRIGGER IF EXISTS trg_message_search_ad");
    db.exec("DROP TABLE IF EXISTS message_search_queue");

    const messages = createMessagesRepo(db);
    expect(createSearchIndex(db).mode).toBe("like");
    // 没有 FTS5 就没有"待回填"：预热轮询不该在这里永远等下去
    expect(messages.indexState()).toEqual({ mode: "like", warmup: "done" });
    expect(messages.syncSearchIndex()).toEqual({ done: true, remaining: 0 });
    const message = messages.append({ sessionId: session.id, role: "user" }).message;
    messages.appendPart({ messageId: message.id, kind: "text", content: "降级也要能搜到牛肉汉堡" });
    const hits = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(hits.map((h) => h.messageId)).toEqual([message.id]);
    expect(hits[0]?.highlightRanges.length).toBe(1);
    // 真的没建虚表：降级不许偷偷建一个半成品索引出来
    const fts = db.prepare("SELECT name FROM sqlite_master WHERE name = 'message_search'").all();
    expect(fts).toHaveLength(0);
    db.close();
  });
});

/**
 * 10 万条消息上的性能基准（用的真实临时库，不是 mock）。
 *
 * 语料必须"像对话"：词表够大、每条消息的词不一样。用十来个词随机拼成的语料，
 * 每条消息都含几乎所有词，"搜什么都是命中几万条"——那种数据只测出 join 的成本，
 * 测不出真实使用下的手感。
 */
describe("性能基准（10 万条）", () => {
  it("典型查询 < 60ms，并记一条 LIKE 对照", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-store-search-bench-"));
    const db = openDb(join(dir, "hibot.db"));
    migrate(db, defaultMigrationsDir());
    const sessions = createSessionsRepo(db);
    const session = sessions.create({ agentId: "a", title: "压力测试" });

    const chars = Array.from(
      "的一是了我不人在他有这上们来到时大地为子中你说生国年着就那和要她出也得里后自以会家可下而过天去能对小多然于心学么之都好看起发当没成只如事把还用第样道想作种开美总从无情己面最女但现前些所同日手又行意动方期它头经长儿回位分爱老因很给名法间斯知世什两次使身者被高已亲其进此话常与活正感",
    );
    let seed = 20261119;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const vocabulary: string[] = [];
    for (let i = 0; i < 5000; i += 1) {
      const length = 2 + Math.floor(rnd() * 3);
      let word = "";
      for (let k = 0; k < length; k += 1) word += chars[Math.floor(rnd() * chars.length)];
      vocabulary.push(word);
    }

    const total = 100_000;
    const started = performance.now();
    db.exec("BEGIN");
    const insertMessage = db.prepare(
      "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at, completed_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)",
    );
    const insertPart = db.prepare(
      "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
    );
    for (let i = 0; i < total; i += 1) {
      const messageId = `m${i}`;
      const createdAt = 1_700_000_000_000 + i;
      insertMessage.run(messageId, session.id, i % 2 === 0 ? "user" : "assistant", i + 1, createdAt);
      let text = "";
      const words = 10 + Math.floor(rnd() * 10);
      for (let k = 0; k < words; k += 1) text += `${vocabulary[Math.floor(rnd() * vocabulary.length)]}，`;
      // 每两万条里有一条确定命中，验"确实搜得到"而不是只看耗时
      if (i % 20_000 === 0) text = `开会时吃了个牛肉汉堡，${text}`;
      insertPart.run(`p${i}`, messageId, text, createdAt);
    }
    db.exec("COMMIT");
    const setupMs = performance.now() - started;

    const messages = createMessagesRepo(db);
    // 这条基准的前提是"这次构建真的带 FTS5"。没有的话应当红在这里，而不是
    // 让人对着一个 60ms 超时去猜是不是查询写慢了
    expect(fts5Available(db)).toBe(true);
    expect(createSearchIndex(db).mode).toBe("fts5");
    expect(messages.indexState().warmup).toBe("pending");

    /*
     * 回填没跑完时一次搜索的实际成本：此刻索引是残缺的，搜索整体走 LIKE。
     * 这正是宿主还没来得及把队列刷完的那段窗口里，用户点搜索要等的时间。
     * 断言命中的条数：慢可以接受，少一条不行。
     */
    const duringAt = performance.now();
    expect(messages.search({ agentId: "a", query: "牛肉汉堡", limit: 20 })).toHaveLength(5);
    const duringMs = performance.now() - duringAt;

    /*
     * 分批回填，**每批单独计时**。
     * 断言单批上限而不是总量：总量由硬件决定，写死一个数只会变成"换台机器就红"的噪音；
     * 单批上限才是真正要守的东西——它决定了回填期间事件循环最长被占多久。
     */
    const batchMs: number[] = [];
    const backfillAt = performance.now();
    let progress = messages.syncSearchIndex({ batchSize: 500, maxBatches: 1 });
    batchMs.push(performance.now() - backfillAt);
    while (!progress.done) {
      const at = performance.now();
      progress = messages.syncSearchIndex({ batchSize: 500, maxBatches: 1 });
      batchMs.push(performance.now() - at);
    }
    const backfillMs = performance.now() - backfillAt;
    const worstBatchMs = Math.max(...batchMs);
    expect(progress.remaining).toBe(0);
    expect(messages.indexState().warmup).toBe("done");

    const measure = (query: string): { ms: number; hits: number } => {
      const at = performance.now();
      const hits = messages.search({ agentId: "a", query, limit: 20 }).length;
      return { ms: performance.now() - at, hits };
    };

    // 冷查询与热查询都量：索引页第一次进缓存的那一下也要算进去
    const distinctive = measure("牛肉汉堡");
    const repeat = measure("牛肉汉堡");

    // 对照：老的 LIKE 全表扫（降级路径的 SQL），同一份数据
    const likeAt = performance.now();
    const likeRows = db
      .prepare(
        `SELECT m.id FROM messages m
           JOIN sessions s ON s.id = m.session_id
           JOIN message_parts p ON p.message_id = m.id
          WHERE s.deleted_at IS NULL AND p.kind = 'text' AND p.content LIKE ? ESCAPE '\\'
          GROUP BY m.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 20`,
      )
      .all("%牛肉汉堡%");
    const likeMs = performance.now() - likeAt;

    console.info(
      `[search-bench] 10 万条：存量回填 ${backfillMs.toFixed(0)}ms（${batchMs.length} 批，最坏 ${worstBatchMs.toFixed(0)}ms/批）｜` +
        `回填未完成时搜索 ${duringMs.toFixed(0)}ms（LIKE 兜底）｜FTS ${distinctive.ms.toFixed(1)}ms / 复测 ${repeat.ms.toFixed(1)}ms / ` +
        `LIKE 对照 ${likeMs.toFixed(1)}ms（对照 ${likeRows.length} 条）｜灌库 ${setupMs.toFixed(0)}ms`,
    );

    expect(distinctive.hits).toBe(5);
    expect(repeat.hits).toBe(5);
    expect(distinctive.ms).toBeLessThan(60);
    expect(repeat.ms).toBeLessThan(60);
    // 单批上限：回填期间最长也就占事件循环这么久（10 万条 200 批，每批约 10ms）
    expect(worstBatchMs).toBeLessThan(200);
    db.close();
  }, 120_000);
});
