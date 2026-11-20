import { allRows, fts5Available, getRow, type Db } from "./db.js";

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
 * 触发器负责"任何写入都登记 rowid"，JS 负责把登记的 rowid 刷进虚表。
 * 好处是搜索结果永远等于库里的当前内容，不会出现"这条漏索引了"的静默错。
 *
 * 为什么刷索引是"分批 + 可中断"的：升级后队列里可能攒着 10 万条存量，
 * 一次性刷完要 2 秒——那 2 秒无论是花在"第一次搜索"还是"启动"上，用户都能感觉到卡。
 * 现在由宿主在启动后的空闲时间一批一批刷（每批 500 行，批间让出事件循环），
 * 刷不完也不影响用：队列非空时搜索整体走 LIKE（与改造前完全一致，只是慢一点），
 * 一条都不会少；刷空了才走 FTS。
 *
 * 回填期间界面上**没有任何提示**，这是刻意的决定，不是漏了：
 * 那一刻搜索照常走 LIKE——结果一条不少，用户看到的就是一次略慢的正常搜索；
 * 而一旦挂出"正在建索引"，一次正常的搜索就被解释成"功能还没准备好"，
 * 比多等 100ms 更让人不安。代价写在明面上：这几秒里搜索走的是 LIKE（同一份 10 万条实测：
 * 宽命中 ≈ 10ms——降级路径也是"窗口 + 早停"；窄命中与一条都不中要扫完整张表的地板
 * ≈ 80–90ms；回填完之后走 FTS5 ≈ 1–2ms——三档都记在 test/search.spec.ts 的基准用例里），
 * 之后再搜就自动变快了。要不要加进度条，先看这两件事：回填本身只有几秒
 * （10 万条 200 批 ≈ 2–3 秒 CPU，且摊在空闲时间），慢速窗口短到不值得解释；
 * 而搜索这条路用户在慢速窗口里得到的仍然是正确结果，没有"坏了"可解释。
 */

/** 搜索实际走的路。上报给健康检查与测试用 */
export type SearchMode = "fts5" | "like";

/**
 * 存量回填的进度：
 * - pending：还没开始刷（队列里攒着升级前的存量）
 * - running：正在分批刷
 * - done：队列空了，索引覆盖了库里全部正文
 */
export type WarmupState = "pending" | "running" | "done";

/** 一次 sync 的进度 */
export interface QueueProgress {
  /**
   * 队列已刷空 = 索引覆盖了库里全部正文，**这时才可以放心走 FTS**。
   * 队列还剩东西时必须退回 LIKE：否则"索引里没有"会变成界面上的"没找到"，
   * 而用户明明记得那句话——静默丢结果是最坏的一种错。
   */
  done: boolean;
  /** 刷完之后队列里还剩多少行 */
  remaining: number;
}

export interface SearchIndexState {
  mode: SearchMode;
  warmup: WarmupState;
}

/** 片段里命中位置前后各留多少个码点 */
const SNIPPET_RADIUS = 40;

const FTS_TABLE = "message_search";
const QUEUE_TABLE = "message_search_queue";

/**
 * 一批刷多少行。实测 10 万条存量总耗时 2.0–2.1s，折下来 500 行约 10ms：
 * 一批就是一个界面帧的量级，刷完就让出事件循环，用户感觉不到它。
 */
const DEFAULT_BATCH_SIZE = 500;

/**
 * 一次 sync 最多刷几批（默认 500×20 = 1 万行）。
 *
 * 单次调用必须有上限：不限量的话，正在排队的那次调用会把 10 万条一口气刷完，
 * 期间事件循环完全停住——那正是要挪走的那 2 秒，只是换了个地方卡。
 */
const DEFAULT_MAX_BATCHES = 20;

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
 * 存量回填要对 10 万条正文各走一遍（实测这一处占了回填总耗时的一半以上），
 * 逐字符调正则在那几个循环里是主要开销。口径与 indexableChars 一致。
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
  /** 只读状态：搜索该走哪条路、存量回填到哪一步 */
  indexState(): SearchIndexState;
  /**
   * 把队列里攒下的正文分批刷进索引。幂等：队列为空就什么都不做。
   *
   * 一次调用最多刷 `batchSize × maxBatches` 行，然后把控制权还给调用方——
   * 批与批之间让出事件循环是调用方的事（宿主在启动后的空闲时间做，见 host 的
   * warmUpSearchIndex）；store 这里不藏任何定时器与全局状态。
   */
  sync(options?: { batchSize?: number; maxBatches?: number }): QueueProgress;
  /** 跑一次 FTS 查询（调用方先确认 sync 的 done 为 true） */
  query(input: { agentId: string; match: string; limit: number }): IndexedHit[];
}

/**
 * 候选窗口的长度：limit 的多少倍、且不少于多少条片段。
 *
 * 10 倍 / 200 条是"一条消息命中几个片段"的余量：界面一屏 20 条，
 * 就算平均一条消息命中 10 个片段也还够；正常数据（1–5 个）远用不满。
 * 用不满的代价只是多扫几十行倒序索引，真正的省法是下面那条"不聚合全部命中"。
 */
const WINDOW_FACTOR = 10;
const WINDOW_MIN = 200;

/**
 * 窗口查询：按"最新优先"取前 N 条命中**片段**的 rowid。
 *
 * 这里就是那个 200ms 的去处。旧形状是"把命中全部聚起来再排序"：
 * 一条宽命中（10 万条里命中 2.5 万条）意味着 2.5 万行的 GROUP BY + ORDER BY，
 * 实测 150–198ms，而界面一屏只显示 20 条——聚合成本是 O(命中数)，窗口是 O(N)，
 * 命中越多差得越远（同一份数据上 8.7 万条命中时旧形状 368ms、窗口 1.5ms）。
 *
 * 早停是 FTS5 自己给的：它能按 rowid 倒序逐行走（查询计划里是 SCAN ... VIRTUAL
 * TABLE INDEX 192），取够 N 条就停，剩下的十万条命中一条都不碰。
 * 按 rowid 而不是 created_at 定窗，是因为只有 rowid 是物理顺序（没有 created_at
 * 索引，按它排就得把命中全扫一遍——实测 179ms，等于白改）。
 */
const WINDOW_SQL = `SELECT rowid AS part_rowid
   FROM ${FTS_TABLE}
  WHERE ${FTS_TABLE} MATCH ?
  ORDER BY rowid DESC
  LIMIT ?`;

/**
 * 把"窗口里的片段 rowid"聚成消息。
 *
 * 一条消息可能有多段正文都命中（助手回复里常是多段），GROUP BY m.id 一次去重；
 * min(p.ordinal) 是为了让 SQLite 按规则取"第一个命中片段"的内容，否则裸列来自
 * 哪一行没有保证——跟老的 LIKE 实现同一个讲究。
 * 排序仍是"新的在前"：用户要的是"最近说过的那句话"，不是相关度。
 *
 * 窗口按片段 rowid 从新到旧取、这里再按 created_at 排：展示顺序仍是产品语义的最新优先。
 * 两者只在"导入/迁移把旧消息以新 rowid 写进来"时不一致，那时进窗口的会是刚写进来的
 * 旧消息——用户刚导完包，先看到刚导进来的那几条反而是他期待的。
 */
const HITS_SQL = `SELECT m.id AS message_id, m.session_id AS session_id, m.role AS role,
        m.created_at AS created_at, m.author_agent_id AS author_agent_id,
        s.agent_id AS agent_id, s.title AS title,
        p.content AS content, min(p.ordinal) AS first_ordinal
   FROM message_parts p
   JOIN messages m ON m.id = p.message_id
   JOIN sessions s ON s.id = m.session_id
  WHERE p.rowid IN (SELECT value FROM json_each(?))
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

/** 一条"窗口查询"：末尾的 LIMIT 参数由 collectHits 每次追加 */
export interface PartWindow {
  sql: string;
  params: Array<string | number>;
}

function toIndexedHit(row: RawIndexedHit): IndexedHit {
  return {
    messageId: row.message_id,
    sessionId: row.session_id,
    agentId: row.agent_id,
    title: row.title,
    role: row.role,
    authorAgentId: row.author_agent_id ?? null,
    content: row.content,
    createdAt: row.created_at,
  };
}

/**
 * 先扫窗口、再只对窗口做去重排序，凑够 limit 条不同消息就收工。
 *
 * 调用方只要给出"怎么扫窗口"（FTS 走索引、LIKE 走降级扫描，见 messages.search）。
 *
 * 为什么要循环，而不是固定取 200 条片段：一条消息可能有多个片段都命中，
 * 别的 Bot 的命中也可能占满窗口——固定窗口会在这些情况下**静默少给结果**
 * （"只显示 3 条"看起来就是"只有 3 条"，没人会怀疑是被截断）。
 * 窗口不够就翻倍重扫，直到凑够 limit 或者窗口已经把命中扫空——
 * "扫空"的唯一信号是返回的片段 rowid 比窗口小，它是循环的终止条件。
 * 正常数据（一条消息 1–5 个片段）第一次就够，循环不跑第二遍。
 */
export function collectHits(
  db: Db,
  window: PartWindow,
  input: { agentId: string; limit: number },
): IndexedHit[] {
  let width = Math.max(input.limit * WINDOW_FACTOR, WINDOW_MIN);
  for (;;) {
    const windowRows = allRows<{ part_rowid: number }>(db, window.sql, ...window.params, width);
    const rows =
      windowRows.length === 0
        ? []
        : allRows<RawIndexedHit>(
            db,
            HITS_SQL,
            JSON.stringify(windowRows.map((row) => row.part_rowid)),
            input.agentId,
            input.agentId,
            input.limit,
          );
    if (rows.length >= input.limit || windowRows.length < width) return rows.map(toIndexedHit);
    width *= 2;
  }
}

export function createSearchIndex(db: Db): SearchIndex {
  let mode: SearchMode | null = null;
  /** 回填是否已经开始过。只有它能把 pending 和 running 分开（两者队列都非空） */
  let warmupStarted = false;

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

  /** 队列里还有多少行待刷（每批都重新数，理由见 sync） */
  function queueRemaining(): number {
    const row = getRow<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${QUEUE_TABLE}`);
    return row?.n ?? 0;
  }

  /**
   * 刷一批：只摘掉这一批的登记，返回这一批实际刷了多少行。
   *
   * 一个事务包住一批的"删旧索引行 + 写新索引行 + 摘登记"：中途失败整体回滚，
   * 剩下的登记还在，下次接着刷。**不能**像老实现那样刷完再 `DELETE FROM queue` 清空整队——
   * 刷到一半崩掉又删了队列，剩下的正文就永远进不了索引，
   * 而搜索会以为自己拿到的是全量（静默丢结果）。
   */
  function flushBatch(limit: number): number {
    const pending = allRows<{ part_rowid: number }>(
      db,
      `SELECT part_rowid FROM ${QUEUE_TABLE} LIMIT ?`,
      limit,
    );
    if (pending.length === 0) return 0;

    const lookup = db.prepare("SELECT kind, content FROM message_parts WHERE rowid = ?");
    const remove = db.prepare(`DELETE FROM ${FTS_TABLE} WHERE rowid = ?`);
    const upsert = db.prepare(`INSERT INTO ${FTS_TABLE}(rowid, chars) VALUES (?, ?)`);
    const dequeue = db.prepare(`DELETE FROM ${QUEUE_TABLE} WHERE part_rowid = ?`);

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
        dequeue.run(row.part_rowid);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return pending.length;
  }

  /**
   * 分批刷队列，返回这一轮的进度。
   *
   * 形状由三件事决定：
   * - **分批**：一次只取 batchSize 行，批间让出事件循环由调用方负责；
   * - **有上限**：单次最多 maxBatches 批，避免一次调用把事件循环占满；
   * - **可续**：只摘掉已刷完的那批 rowid，剩下的下次接着来。
   */
  function sync(options: { batchSize?: number; maxBatches?: number } = {}): QueueProgress {
    /*
     * 没有 FTS5 就什么都不刷，队列也**不清空**：那批 rowid 是唯一记得
     * "这些正文还没进索引"的地方，将来换成带 FTS5 的构建时还得靠它补课。
     */
    if (resolveMode() !== "fts5") return { done: true, remaining: 0 };

    const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;

    let remaining = queueRemaining();
    if (remaining > 0) warmupStarted = true;
    for (let batch = 0; batch < maxBatches && remaining > 0; batch += 1) {
      flushBatch(batchSize);
      /*
       * 每批都重新数一遍，而不是拿 remaining 减去刷掉的行数。
       * 第二个窗口、dev:host CLI 也可能在同一条 WAL 上写（ADR-0012），
       * 算出来的差值会少报；少报 = 调用方以为刷完了，于是拿不完整的索引去搜。
       */
      remaining = queueRemaining();
    }
    return { done: remaining === 0, remaining };
  }

  /**
   * 只读状态：搜索该走哪条路、存量回填到哪一步。给健康检查、启动预热与测试用。
   *
   * warmup 的口径就是"队列里还有没有没进索引的正文"——它同时是
   * "此刻走 FTS 的结果是否完整"的开关（见 messages.search）。
   */
  function indexState(): SearchIndexState {
    const current = resolveMode();
    // 没有 FTS5 就没有"待回填"这回事：搜索从头到尾走 LIKE，
    // 报 pending/running 只会让预热轮询永远等下去
    if (current !== "fts5") return { mode: current, warmup: "done" };
    if (queueRemaining() === 0) return { mode: current, warmup: "done" };
    return { mode: current, warmup: warmupStarted ? "running" : "pending" };
  }

  function query(input: { agentId: string; match: string; limit: number }): IndexedHit[] {
    // NaN 会被绑成 NULL，LIMIT NULL 等于不限量（同一个坑历史接口踩过）
    const limit = Number.isFinite(input.limit) ? Math.max(1, Math.trunc(input.limit)) : 20;
    return collectHits(db, { sql: WINDOW_SQL, params: [input.match] }, { agentId: input.agentId, limit });
  }

  return {
    get mode(): SearchMode {
      return resolveMode();
    },
    indexState,
    sync,
    query,
  };
}
