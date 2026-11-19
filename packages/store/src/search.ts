import { allRows, fts5Available, type Db } from "./db.js";

/**
 * 会话内搜索的全文索引（FTS5）+ 命中片段/高亮。
 *
 * 索引里存的不是原文，而是"按字切开、空格连接"的正文（"牛肉汉堡" → "牛 肉 汉 堡"）：
 * SQLite 的 unicode61 分词器把一整串汉字当成一个 token，搜"汉堡"命中不了"牛肉汉堡"。
 * 用户搜的就是这种任意子串，所以索引侧先拆单字，查询侧把关键词也拆成单字短语
 * （"汉 堡"），FTS5 的短语匹配要求相邻 → 等价于子串匹配。
 *
 * 为什么不引外部分词器：node:sqlite 没有可插拔 tokenizer 的接口，引 C 扩展要重编 SQLite，
 * 这是"不加依赖"硬约束下走不通的路。按字切对中文是可接受的（"汉堡"仍能命中"牛肉汉堡"），
 * 代价是索引比按词大，但没有一行额外代码和二进制。
 *
 * 为什么正文不直接写进虚表，而要经过 migrations/0018 张开的队列表：
 * 拆字只能在 JS 里做，而 message_parts 的写入并不都经过 store（导入包、老代码、直接 SQL）。
 * 触发器负责"任何写入都登记 rowid"，JS 负责在搜索前把登记的 rowid 刷进虚表。
 * 好处是搜索结果永远等于库里的当前内容，不会出现"这条漏索引了"的静默错。
 */

/** 搜索实际走的路。上报给健康检查与测试用 */
export type SearchMode = "fts5" | "like";

/** 片段里命中位置前后各留多少个码点 */
const SNIPPET_RADIUS = 40;

const FTS_TABLE = "message_search";
const QUEUE_TABLE = "message_search_queue";

/**
 * "可检索字符"的唯一口径：字母、数字、汉字（以及其它文字）。
 *
 * 索引侧与查询侧必须用同一个判定，否则会出现"索引里有、查询没拆"的偏差，
 * 命中就会飘。标点、空白、符号一律当分隔符丢掉：它们在 FTS5 里不产生 token，
 * 留着还会把 它说"你好" 这种查询变成用户看不懂的语法错误。
 */
const INDEXABLE = /[\p{L}\p{N}]/u;

/** 把一个字符拆成小写后的码点（个别字符小写后会变成两个，例如 İ） */
function indexableChars(text: string): string[] {
  const chars: string[] = [];
  for (const ch of text) {
    if (!INDEXABLE.test(ch)) continue;
    for (const lower of ch.toLowerCase()) chars.push(lower);
  }
  return chars;
}

/** 不可检索的字符（标点、空白、符号），见 INDEXABLE */
const NON_INDEXABLE = /[^\p{L}\p{N}]+/gu;

/**
 * 索引里存的正文形态："牛肉汉堡" → "牛 肉 汉 堡"。
 *
 * 实现上先整段正则替掉不可检索的字符再拆码点，而不是逐字符 test：
 * 升级后第一次搜索要把存量正文一次性刷进索引（10 万条消息实测 2.7s→1.4s），
 * 逐字符调正则在那个循环里是主要开销。口径与 indexableChars 一致。
 */
export function toIndexText(text: string): string {
  return Array.from(text.replace(NON_INDEXABLE, "").toLowerCase()).join(" ");
}

export interface MatchPlan {
  /** 直接喂给 FTS5 MATCH 的表达式 */
  match: string;
  /** 原始关键词（按空白切），片段高亮按它定位 */
  terms: string[];
}

/**
 * 把用户输入的 q 变成 FTS5 的 MATCH 表达式。
 *
 * 按空白切词，每个词拆成单字短语，词之间 AND——用户搜"会议 纪要"是想要同时含有
 * 这两段话的消息，不是想要按 FTS5 的语法写查询。返回 null 表示这句里没有任何
 * 可检索的字（例如只搜了 "%" 或 "…"），调用方要退回 LIKE：
 * 标点不进索引，硬查只会得到"没找到"，而用户明明记得那句话里有它。
 */
export function planMatch(query: string): MatchPlan | null {
  const terms: string[] = [];
  const phrases: string[] = [];
  /*
   * 标点/符号也当分隔符，跟索引侧同一个口径。
   * 用户打「折扣-(乱花)*」想要的是"同时含折扣和乱花"，不是"含一个带括号的短语"——
   * 把符号留在词里，那句查询就只剩个空结果，而用户看不出为什么。
   */
  for (const word of query.split(/[^\p{L}\p{N}]+/u)) {
    const chars = indexableChars(word);
    if (chars.length === 0) continue;
    terms.push(word);
    // 短语内部只有字母/数字/空格，用户输入里的引号、星号、括号到不了这里，
    // 所以这里拼出来的表达式不可能被塞进语法
    phrases.push(`"${chars.join(" ")}"`);
  }
  if (phrases.length === 0) return null;
  return { match: phrases.join(" AND "), terms };
}

export interface SnippetHit {
  /** 命中位置前后各一小段，换行已压成空格 */
  snippet: string;
  /** 片段里要高亮的位置：相对 snippet 的**码点**下标，左闭右开 */
  highlightRanges: Array<[number, number]>;
}

/**
 * 找出片段里所有关键词出现的位置（码点下标）。
 *
 * 合并相邻/重叠的区间：同一串关键词分两段画会让中间多一道缝，看起来像两个词。
 */
function hitRanges(text: string, terms: string[]): Array<[number, number]> {
  const lower = text.toLowerCase();
  const found: Array<[number, number]> = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (needle === "") continue;
    let at = lower.indexOf(needle);
    while (at >= 0) {
      // indexOf 给的是 UTF-16 下标，含 emoji 时和码点下标不等，换算一次
      const start = Array.from(text.slice(0, at)).length;
      found.push([start, start + Array.from(needle).length]);
      at = lower.indexOf(needle, at + needle.length);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of found) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * 截一段命中附近的文字，并给出高亮位置。
 *
 * 换行压成空格：列表里一行显示，留着 \n 会把后半截藏到看不见的地方。
 * 按码点切而不是按 UTF-16 下标：emoji 占两个单元，硬切会切出半个代理对。
 */
export function makeSnippet(content: string, terms: string[], radius = SNIPPET_RADIUS): SnippetHit {
  const flat = content.replace(/\s+/gu, " ");
  const chars = Array.from(flat);
  const lower = flat.toLowerCase();

  // 锚点：最早出现的那个关键词（同一段话里出现多次时以第一次为准，跟用户读的顺序一致）
  let anchor: { start: number; end: number } | null = null;
  for (const term of terms) {
    const at = lower.indexOf(term.toLowerCase());
    if (at < 0) continue;
    const start = Array.from(flat.slice(0, at)).length;
    if (anchor === null || start < anchor.start) {
      anchor = { start, end: start + Array.from(term).length };
    }
  }

  const from = anchor === null ? 0 : Math.max(0, anchor.start - radius);
  const to =
    anchor === null ? Math.min(chars.length, radius * 2) : Math.min(chars.length, anchor.end + radius);
  const snippet = `${from > 0 ? "…" : ""}${chars.slice(from, to).join("")}${to < chars.length ? "…" : ""}`;
  return { snippet, highlightRanges: hitRanges(snippet, terms) };
}

/** FTS 查出来的一行；片段与高亮由调用方按 terms 再算（见 makeSnippet） */
export interface IndexedHit {
  messageId: string;
  sessionId: string;
  agentId: string;
  title: string | null;
  role: "user" | "assistant" | "system";
  authorAgentId: string | null;
  /** 命中片段所在那段正文的原文 */
  content: string;
  createdAt: number;
}

interface RawIndexedHit {
  message_id: string;
  session_id: string;
  agent_id: string;
  title: string | null;
  role: "user" | "assistant" | "system";
  author_agent_id: string | null;
  content: string;
  created_at: number;
}

export interface SearchIndex {
  /** 实际走的路。第一次访问时才探测：探测要建虚表，不该在打开库时就做 */
  readonly mode: SearchMode;
  /** 把队列里攒下的正文刷进索引。幂等：队列为空就什么都不做 */
  sync(): void;
  /** 跑一次 FTS 查询（调用方先 sync） */
  query(input: { agentId: string; match: string; limit: number }): IndexedHit[];
}

/**
 * 索引侧的查询 SQL。
 *
 * 一条消息可能有多段正文都命中（助手回复里常是多段），GROUP BY m.id 一次去重；
 * min(p.ordinal) 是为了让 SQLite 按规则取"第一个命中片段"的内容，否则裸列来自
 * 哪一行没有保证——跟老的 LIKE 实现同一个讲究。
 * 排序仍是"新的在前"：用户要的是"最近说过的那句话"，不是相关度。
 */
const QUERY_SQL = `SELECT m.id AS message_id, m.session_id AS session_id, m.role AS role,
        m.created_at AS created_at, m.author_agent_id AS author_agent_id,
        s.agent_id AS agent_id, s.title AS title,
        p.content AS content, min(p.ordinal) AS first_ordinal
   FROM ${FTS_TABLE}
   JOIN message_parts p ON p.rowid = ${FTS_TABLE}.rowid
   JOIN messages m ON m.id = p.message_id
   JOIN sessions s ON s.id = m.session_id
  WHERE ${FTS_TABLE} MATCH ?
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

export function createSearchIndex(db: Db): SearchIndex {
  let mode: SearchMode | null = null;

  function resolveMode(): SearchMode {
    if (mode !== null) return mode;
    // 队列表是 0018 建的：没有它，触发器式登记不存在，索引刷不起来
    const hasQueue =
      allRows<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        QUEUE_TABLE,
      ).length > 0;
    if (!hasQueue || !fts5Available(db)) {
      mode = "like";
      return mode;
    }
    try {
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE} USING fts5(chars, tokenize='unicode61')`,
      );
      mode = "fts5";
    } catch {
      // 没编进 FTS5 的构建：老实用 LIKE。搜索慢一点，总比整块功能报错强
      mode = "like";
    }
    return mode;
  }

  function sync(): void {
    /*
     * 没有 FTS5 就什么都不刷，队列也**不清空**：那批 rowid 是唯一记得
     * "这些正文还没进索引"的地方，将来换成带 FTS5 的构建时还得靠它补课。
     */
    if (resolveMode() !== "fts5") return;
    const pending = allRows<{ part_rowid: number }>(db, `SELECT part_rowid FROM ${QUEUE_TABLE}`);
    if (pending.length === 0) return;

    const lookup = db.prepare("SELECT kind, content FROM message_parts WHERE rowid = ?");
    const remove = db.prepare(`DELETE FROM ${FTS_TABLE} WHERE rowid = ?`);
    const upsert = db.prepare(`INSERT INTO ${FTS_TABLE}(rowid, chars) VALUES (?, ?)`);

    /*
     * 一次事务刷完：中途失败就整体回滚，队列还在，下次搜索会重来。
     * 不能边刷边删队列——刷到一半崩掉又删了队列，那批正文就永远进不了索引了。
     */
    db.exec("BEGIN");
    try {
      for (const row of pending) {
        // 按 rowid 读回当前内容，而不是信队列（队列只存 rowid）：同一片段流式写几百次，
        // 也只在这里拆一次字
        const part = lookup.get(row.part_rowid) as { kind: string; content: string } | undefined;
        remove.run(row.part_rowid);
        if (part !== undefined && part.kind === "text") {
          const indexed = toIndexText(part.content);
          // 空正文（只有标点/还没写出字）不必占一行索引
          if (indexed !== "") upsert.run(row.part_rowid, indexed);
        }
      }
      db.exec(`DELETE FROM ${QUEUE_TABLE}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function query(input: { agentId: string; match: string; limit: number }): IndexedHit[] {
    // NaN 会被绑成 NULL，LIMIT NULL 等于不限量（同一个坑历史接口踩过）
    const limit = Number.isFinite(input.limit) ? Math.max(1, Math.trunc(input.limit)) : 20;
    const rows = allRows<RawIndexedHit>(
      db,
      QUERY_SQL,
      input.match,
      input.agentId,
      input.agentId,
      limit,
    );
    return rows.map((row) => ({
      messageId: row.message_id,
      sessionId: row.session_id,
      agentId: row.agent_id,
      title: row.title,
      role: row.role,
      authorAgentId: row.author_agent_id ?? null,
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  return {
    get mode(): SearchMode {
      return resolveMode();
    },
    sync,
    query,
  };
}
