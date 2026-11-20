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

/**
 * 同一个查询形状量 runs 次（先热身一次丢掉），返回最后一次的命中和中位/最坏。
 *
 * 热身那一次不算：第一次要立查询计划、读虚表内部表（见下面基准里的"首查"一格），
 * 混进中位会把"形状本身的成本"和"一次性的准备成本"搅在一起。
 */
function timeShape(
  run: () => string[],
  runs = 6,
): { ids: string[]; median: number; worst: number } {
  run();
  const times: number[] = [];
  let ids: string[] = [];
  for (let index = 0; index < runs; index += 1) {
    const at = performance.now();
    ids = run();
    times.push(performance.now() - at);
  }
  const sorted = times.toSorted((a, b) => a - b);
  return { ids, median: sorted[Math.floor(sorted.length / 2)] ?? 0, worst: Math.max(...times) };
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

/**
 * 窗口查询的行为：命中再多也只取前几十条，但**不许因此少给结果**。
 *
 * 这几条守的是同一个东西的几种失法：多片段命中把窗口占满（少给）、
 * 别的 Bot 的命中把窗口占满（静默返回空）。两种都会长得像"就这么多结果"，
 * 界面没有任何地方能让人看出被截断——所以只能在这里钉死。
 */
describe("窗口查询（不再把全部命中聚起来）", () => {
  it("同一条消息多段正文命中只算一条，片段取第一个命中片段", () => {
    const { db, messages, sessionId } = freshDb();
    const message = messages.append({ sessionId, role: "assistant" }).message;
    messages.appendPart({ messageId: message.id, kind: "text", content: "先说牛肉汉堡" });
    messages.appendPart({ messageId: message.id, kind: "text", content: "再说汉堡店排了长队" });
    messages.appendPart({ messageId: message.id, kind: "text", content: "最后说了别的事" });

    const hits = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(hits).toHaveLength(1);
    // 取第一个命中片段（ordinal 最小），不是最后写进去的那段
    expect(hits[0]?.snippet).toContain("牛肉汉堡");
    db.close();
  });

  it("一条消息的命中片段占满窗口时不会少给结果（窗口翻倍继续取）", () => {
    const { db, messages, sessionId } = freshDb();
    const noisy = messages.append({ sessionId, role: "assistant" }).message;
    const fresh = Array.from({ length: 25 }, () =>
      messages.append({ sessionId, role: "user" }).message.id,
    );
    for (const id of fresh) {
      messages.appendPart({ messageId: id, kind: "text", content: "汉堡店又排队了" });
    }
    /*
     * 250 个命中片段全部挂在同一条（更早的）消息上，而且是最新写进去的：
     * 窗口按片段 rowid 从新到旧取，前 200 条全是它，聚合后只有 1 条结果。
     * 窗口不翻倍的话这里会返回 1 条——而库里其实有 26 条命中。
     */
    for (let index = 0; index < 250; index += 1) {
      messages.appendPart({ messageId: noisy.id, kind: "text", content: `汉堡第 ${index} 段` });
    }

    const hits = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(hits).toHaveLength(20);
    // 那条早消息是最旧的，最新优先的 20 条里不该有它
    expect(hits.some((hit) => hit.messageId === noisy.id)).toBe(false);
    db.close();
  });

  it("别的 Bot 的命中占满窗口时，仍能返回这个 Bot 的命中", () => {
    const { db, messages, sessionId } = freshDb();
    const mine = Array.from({ length: 3 }, () => {
      const id = messages.append({ sessionId, role: "user" }).message.id;
      messages.appendPart({ messageId: id, kind: "text", content: "汉堡在这边" });
      return id;
    });

    // 另一个 Bot 的 250 条命中都更晚写进来（rowid 更大）→ 它们占满前 200 条的窗口
    const other = createSessionsRepo(db).create({ agentId: "b", title: "别的 Bot" });
    for (let index = 0; index < 250; index += 1) {
      const id = messages.append({ sessionId: other.id, role: "user" }).message.id;
      messages.appendPart({ messageId: id, kind: "text", content: `汉堡第 ${index} 条` });
    }

    // 不翻倍的话：窗口里 200 条全是别人的，聚合后 0 条 —— 静默返回"没找到"
    const hits = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(hits.map((hit) => hit.messageId).toSorted()).toEqual(mine.toSorted());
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

  it("降级路径同样只取 limit 条、最新优先（窗口 + 早停对 LIKE 一样成立）", () => {
    const { db } = freshDb();
    db.exec("DROP TRIGGER IF EXISTS trg_message_search_ai");
    db.exec("DROP TRIGGER IF EXISTS trg_message_search_au");
    db.exec("DROP TRIGGER IF EXISTS trg_message_search_ad");
    db.exec("DROP TABLE IF EXISTS message_search_queue");
    const messages = createMessagesRepo(db);
    const session = createSessionsRepo(db).create({ agentId: "a", title: "降级排序" });

    const ids = Array.from({ length: 30 }, (_unused, index) => {
      const id = messages.append({ sessionId: session.id, role: "user" }).message.id;
      messages.appendPart({ messageId: id, kind: "text", content: `第 ${index} 条说汉堡` });
      return id;
    });

    const hits = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
    expect(hits).toHaveLength(20);
    // 最新优先：留下的是最后写的 20 条，倒序；不是随便 20 条
    expect(hits.map((hit) => hit.messageId)).toEqual(ids.slice(10).toReversed());
    db.close();
  });
});

/**
 * 10 万条消息上的性能基准（用的真实临时库，不是 mock）。
 *
 * 语料必须"像对话"：词表够大、每条消息的词不一样。用十来个词随机拼成的语料，
 * 每条消息都含几乎所有词，"搜什么都是命中几万条"——那种数据只测出 join 的成本，
 * 测不出真实使用下的手感。
 *
 * 报三把尺子，别混成一把：
 * - **回填完成后的首查**：一次性成本（虚表刚灌满、第一次去查它），给宽阈值但必须打印；
 * - **稳定查询**：用户连着搜时的手感，60ms；
 * - **LIKE 对照**：改造前的成本，用来说明"索引到底买到了什么"。
 * 首查慢不等于坏，但一定要能看见——把它并进"稳定查询"里只看一个数，
 * 要么宽到失去意义，要么紧到天天红。
 */
describe("性能基准（10 万条）", () => {
  it("回填完成后首查单独记一笔、稳定查询 < 60ms，并记一条 LIKE 对照", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-store-search-bench-"));
    const dbPath = join(dir, "hibot.db");
    const db = openDb(dbPath);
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

    const measure = (repo: typeof messages, query: string): { ms: number; hits: number } => {
      const at = performance.now();
      const hits = repo.search({ agentId: "a", query, limit: 20 }).length;
      return { ms: performance.now() - at, hits };
    };

    /*
     * 回填完成之后的**第一次** FTS 查询，单独量、单独断言。
     *
     * 为什么它必须是一条独立的数：这 10 万条正文是刚刚才写进虚表的，第一次去查
     * 要先把虚表的内部表读出来、给那句 MATCH 立一次查询计划。它只发生一次，
     * 但正好落在"用户第一次点搜索"上——和"第 3 次搜索"不是同一件事。
     * 阈值给宽到 300ms（一次性的成本可以忍），但**实测值必须打出来**：
     * 宽阈值配上不打印的数字，等于把"哪天从 2ms 变成 250ms"藏起来。
     */
    const firstAfterBackfill = measure(messages, "牛肉汉堡");
    /*
     * 后续查询：用户在同一个索引上连着搜，这一档才是日常手感，卡 60ms。
     * 连跑 5 次取最坏值：单次取值撞上一次 GC 就红，而"最坏值也在预算内"才是承诺。
     * 60ms 顺带守住了另一件事——**不许悄悄退回 LIKE**：同一份数据上 LIKE 要 70-80ms
     * （下面那条对照），一旦哪天索引没刷成、搜索静默降级，这条会红而不是"看起来还行"。
     */
    const steady = Array.from({ length: 5 }, () => measure(messages, "牛肉汉堡"));
    const worstSteady = Math.max(...steady.map((run) => run.ms));
    const medianSteady = steady.map((run) => run.ms).toSorted((a, b) => a - b)[2]!;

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

    /*
     * 宽命中的三形状对比（本支线的验收数字）。
     *
     * 这份语料里搜「的」命中约四分之一（2.5 万上下），正好是"宽命中"那一档。
     * 三个形状喂同一份数据、同一份命中集合，区别只有"取多少行"：
     * - 现状：GROUP BY m.id + ORDER BY，把 2.5 万条命中全聚起来再截 20 条，
     *   成本 O(命中数)；
     * - 倒序扫描：把命中 rowid 物化成一个集合，再从 messages 按 rowid 倒序逐条
     *   问"这条命中没有"，凑够 20 条不同消息就停——但物化那 2.5 万条仍是 O(命中数)；
     * - 候选窗口（落地的形状）：先按片段 rowid 倒序取 200 条（FTS5 能早停），
     *   再只对这 200 条聚合，成本 O(窗口)。
     * 三者命中集合相同，所以结果的 message_id 必须一模一样——这是"换了形状没换语义"
     * 唯一机器可查的证据（这份语料的 created_at 与 rowid 同序，两种排序结果一致）。
     */
    const wideQuery = "的";
    const widePlan = planMatch(wideQuery);
    if (widePlan === null) throw new Error("宽命中查询没构造出 MATCH 表达式");
    const wideMatch = widePlan.match;
    const wideCount = (
      db.prepare("SELECT COUNT(*) AS n FROM message_search WHERE message_search MATCH ?").get(wideMatch) as {
        n: number;
      }
    ).n;

    const OLD_SHAPE_SQL = `SELECT m.id AS message_id
       FROM message_search
       JOIN message_parts p ON p.rowid = message_search.rowid
       JOIN messages m ON m.id = p.message_id
       JOIN sessions s ON s.id = m.session_id
      WHERE message_search MATCH ?
        AND s.deleted_at IS NULL
        AND (
          s.agent_id = ?
          OR EXISTS (
            SELECT 1 FROM session_participants sp
             WHERE sp.session_id = s.id AND sp.agent_id = ?
          )
        )
      GROUP BY m.id
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT ?`;
    const REVERSE_SCAN_SQL = `WITH hit AS MATERIALIZED (
        SELECT rowid AS rid FROM message_search WHERE message_search MATCH ?
      )
      SELECT m.id AS message_id,
        (
          SELECT p2.content FROM message_parts p2
           WHERE p2.message_id = m.id AND p2.rowid IN (SELECT rid FROM hit)
           ORDER BY p2.ordinal LIMIT 1
        ) AS content
       FROM messages m
       JOIN sessions s ON s.id = m.session_id
      WHERE s.deleted_at IS NULL
        AND (
          s.agent_id = ?
          OR EXISTS (
            SELECT 1 FROM session_participants sp
             WHERE sp.session_id = s.id AND sp.agent_id = ?
          )
        )
        AND EXISTS (
          SELECT 1 FROM message_parts p WHERE p.message_id = m.id
           AND p.rowid IN (SELECT rid FROM hit)
        )
      ORDER BY m.rowid DESC
      LIMIT ?`;
    const oldShapeStmt = db.prepare(OLD_SHAPE_SQL);
    const reverseScanStmt = db.prepare(REVERSE_SCAN_SQL);


    const wideOld = timeShape(() =>
      (oldShapeStmt.all(wideMatch, "a", "a", 20) as Array<{ message_id: string }>).map((row) => row.message_id),
    );
    const wideReverse = timeShape(() =>
      (reverseScanStmt.all(wideMatch, "a", "a", 20) as Array<{ message_id: string }>).map(
        (row) => row.message_id,
      ),
    );
    // 落地的形状就是从 messages.search 走的那条路（含刷队列与片段计算，不是裸 SQL）
    const wideWindow = timeShape(() =>
      messages.search({ agentId: "a", query: wideQuery, limit: 20 }).map((hit) => hit.messageId),
    );
    console.info(
      `[search-shape] 宽命中 ${wideCount} 条 × 6 次：现状 中位 ${wideOld.median.toFixed(1)}ms（最坏 ${wideOld.worst.toFixed(1)}）｜` +
        `倒序扫描 中位 ${wideReverse.median.toFixed(1)}ms（最坏 ${wideReverse.worst.toFixed(1)}）｜` +
        `候选窗口 中位 ${wideWindow.median.toFixed(1)}ms（最坏 ${wideWindow.worst.toFixed(1)}）`,
    );
    // 命中够多，这条基准才叫"宽命中"：语料固定，数就是固定的
    expect(wideCount).toBeGreaterThan(20_000);
    expect(wideWindow.ids).toHaveLength(20);
    // 换形状没换语义：三条路给出同一批消息、同一个顺序
    expect(wideOld.ids).toEqual(wideWindow.ids);
    expect(wideReverse.ids).toEqual(wideWindow.ids);
    /*
     * 两道尺子：稳定性与"形状没被改回去"。
     * 60ms 与下面稳定查询同一个量级（实测 1–2ms，留了 30 倍余量）；
     * "比现状快 3 倍以上"是防回归——有人把窗口改回"聚合全部命中"，这条会红，
     * 而不是靠某天有人记得跑一次基准。
     */
    expect(wideWindow.worst).toBeLessThan(60);
    expect(wideWindow.median).toBeLessThan(wideOld.median / 3);

    /*
     * 再量一遍"重启之后第一次搜"：上面那次是同一个连接、同一次会话里刚刷完就查，
     * 页缓存是满的；真实用户的稳态多半是"上次升完级、关了应用、第二天再打开来搜"。
     * 换一个连接查同一个库就等于换了一份 SQLite 页缓存（OS 文件缓存仍是热的——
     * Windows 上没法可靠地丢掉它，所以这一档是**下界**，真冷盘只会更慢）。
     * 它单独量，是因为"开工第一下慢"比"搜到第 4 次才慢"更刺眼。
     */
    db.close();
    const reopenedDb = openDb(dbPath);
    const reopened = createMessagesRepo(reopenedDb);
    expect(reopened.indexState()).toEqual({ mode: "fts5", warmup: "done" });
    const firstAfterReopen = measure(reopened, "牛肉汉堡");
    const steadyAfterReopen = Array.from({ length: 3 }, () => measure(reopened, "牛肉汉堡"));
    const worstAfterReopen = Math.max(...steadyAfterReopen.map((run) => run.ms));

    console.info(
      `[search-bench] 10 万条：存量回填 ${backfillMs.toFixed(0)}ms（${batchMs.length} 批，最坏 ${worstBatchMs.toFixed(0)}ms/批）｜` +
        `回填未完成时搜索 ${duringMs.toFixed(0)}ms（LIKE 兜底）｜` +
        `回填完成后首查 ${firstAfterBackfill.ms.toFixed(1)}ms、稳定中位 ${medianSteady.toFixed(1)}ms（最坏 ${worstSteady.toFixed(1)}ms）｜` +
        `换连接首查 ${firstAfterReopen.ms.toFixed(1)}ms、稳定最坏 ${worstAfterReopen.toFixed(1)}ms｜` +
        `LIKE 对照 ${likeMs.toFixed(1)}ms（对照 ${likeRows.length} 条）｜灌库 ${setupMs.toFixed(0)}ms`,
    );

    // 命中的条数三条路必须一样：慢可以谈，少一条不行
    for (const run of [firstAfterBackfill, firstAfterReopen, ...steady, ...steadyAfterReopen]) {
      expect(run.hits).toBe(5);
    }
    // 首查：只发生一次，宽到 300ms。实测值在上面那行日志里——不看数字就看不出退步
    expect(firstAfterBackfill.ms).toBeLessThan(300);
    expect(firstAfterReopen.ms).toBeLessThan(300);
    // 稳定态才是用户每天的手感
    expect(worstSteady).toBeLessThan(60);
    expect(worstAfterReopen).toBeLessThan(60);
    // 单批上限：回填期间最长也就占事件循环这么久（10 万条 200 批，每批约 10ms）
    expect(worstBatchMs).toBeLessThan(200);
    reopenedDb.close();
  }, 120_000);
});
