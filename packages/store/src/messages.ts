import { parseCompactionPayload, type CompactionPayload } from "@hibot/protocol";
import { allRows, getRow, runStatement, type Db } from "./db.js";
import { newId } from "./ids.js";
import { collectHits, createSearchIndex, makeSnippet, planMatch } from "./search.js";

export type Role = "user" | "assistant" | "system";
export type PartKind = "text" | "reasoning" | "tool_call" | "attachment" | "compaction";

export interface MessageRow {
  id: string;
  sessionId: string;
  role: Role;
  seq: number;
  clientMessageId: string | null;
  /** assistant 消息的作者（群聊里区分是哪只 Bot 说的）；用户/系统消息为 null */
  authorAgentId: string | null;
  /** 这条回复是被哪位同事委派出来的；null = 不是委派（用户直接唤醒的） */
  delegatedByAgentId: string | null;
  /** 委派时的那句交办原文（发起委派那条回复的第一行） */
  delegationReason: string | null;
  createdAt: number;
  /**
   * 这条回复跑完（含正常结束、出错收尾、被用户停止）的时间。
   * null = 还没完成：可能是正在流式输出，也可能是中途失败留下的半截。
   * 内联重试靠它判断"这个用户消息后面有没有已经答完的回复"。
   */
  completedAt: number | null;
  /** Explicit skill invocation captured with this user message, if any. */
  skillId: string | null;
  skillBody: string | null;
  /** Bot ids authorized to expand the skill snapshot when this message was sent. */
  skillAgentIds: string[];
}

export interface PartRow {
  id: string;
  messageId: string;
  kind: PartKind;
  ordinal: number;
  content: string;
  createdAt: number;
}

export interface ActiveCompaction {
  id: string;
  content: string;
  payload: CompactionPayload;
  seq: number;
}

/** 一页消息：按 seq 升序，hasMore 表示这一页之前还有更早的。 */
export interface MessagePage {
  messages: Array<MessageRow & { parts: PartRow[] }>;
  hasMore: boolean;
}

interface RawMessage {
  id: string;
  session_id: string;
  role: Role;
  seq: number;
  client_message_id: string | null;
  author_agent_id: string | null;
  delegated_by_agent_id: string | null;
  delegation_reason: string | null;
  created_at: number;
  completed_at: number | null;
  skill_id: string | null;
  skill_body: string | null;
  skill_agent_ids: string;
}
interface RawPart {
  id: string;
  message_id: string;
  kind: PartKind;
  ordinal: number;
  content: string;
  created_at: number;
}

/** 搜索命中的一条消息（同一消息命中多个片段只算一条） */
export interface SearchHitRow {
  sessionId: string;
  agentId: string;
  /** 会话标题；没起过名的是 null */
  title: string | null;
  messageId: string;
  role: Role;
  /** 命中位置前后各一小段，换行已压成空格 */
  snippet: string;
  /**
   * 片段里该高亮的位置（相对 snippet 的码点下标，左闭右开）。
   *
   * 不返回带标签的字符串：片段是用户/模型写进库的原文，拼 HTML 再 innerHTML
   * 就是一条注入路径。界面按区间切文本节点渲染 <mark>。
   */
  highlightRanges: Array<[number, number]>;
  /** 这条消息的作者（群聊里用户要认出是谁说的）；用户消息为 null */
  authorAgentId: string | null;
  createdAt: number;
}

/**
 * LIKE 的通配符必须转义。
 *
 * 用户搜「100%」或「a_b」时，不转义就成了"以 100 开头"/"a 加任意一个字符"，
 * 返回一堆不相干的结果——而且用户看不出为什么。反斜杠自己要先转，
 * 否则「\%」会被拆成"转义符 + 通配符"，转义等于没做。
 */
function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

function parseSkillAgentIds(raw: string | null | undefined): string[] {
  if (raw === undefined || raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((id): id is string => typeof id === "string") ? parsed : [];
  } catch {
    return [];
  }
}

const toMessage = (r: RawMessage): MessageRow => ({
  id: r.id,
  sessionId: r.session_id,
  role: r.role,
  seq: r.seq,
  clientMessageId: r.client_message_id,
  authorAgentId: r.author_agent_id ?? null,
  delegatedByAgentId: r.delegated_by_agent_id ?? null,
  delegationReason: r.delegation_reason ?? null,
  createdAt: r.created_at,
  completedAt: r.completed_at ?? null,
  skillId: r.skill_id ?? null,
  skillBody: r.skill_body ?? null,
  skillAgentIds: parseSkillAgentIds(r.skill_agent_ids),
});

const toPart = (p: RawPart): PartRow => ({
  id: p.id,
  messageId: p.message_id,
  kind: p.kind,
  ordinal: p.ordinal,
  content: p.content,
  createdAt: p.created_at,
});

export function createMessagesRepo(db: Db) {
  // 全文索引在第一次搜索时才真正探测/建虚表（见 search.ts 的 resolveMode）
  const searchIndex = createSearchIndex(db);

  /**
   * 取一页"最近优先"的消息行（DESC），多取一条判断 hasMore。
   *
   * (session_id, seq) 上有 UNIQUE 约束带来的自动索引，ORDER BY seq DESC 直接走索引；
   * 不要改成先查全量再切，长对话上那是把整个会话读进内存。
   */
  function selectPage(
    sessionId: string,
    limit: number,
    beforeSeq?: number,
    inclusive = false,
  ): { rows: RawMessage[]; hasMore: boolean; limit: number } {
    // NaN 绑成 LIMIT NULL 等于不限量：调用方传坏值时退回旧默认值
    const capped = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 100;
    /**
     * 上界两种口径，不能混：
     * - 分页翻更早用 **严格小于**：上界是上一页的第一条，含进来就会重复显示它；
     * - 群聊截断用 **小于等于**：上界是本轮那条用户消息，它必须留在上下文里
     *   （模型要看见用户刚问的那句话），只是不能看见同事正在写的半截回复。
     */
    const rows = allRows<RawMessage>(
      db,
      beforeSeq === undefined
        ? "SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?"
        : `SELECT * FROM messages WHERE session_id = ? AND seq ${inclusive ? "<=" : "<"} ? ORDER BY seq DESC LIMIT ?`,
      ...(beforeSeq === undefined ? [sessionId, capped + 1] : [sessionId, beforeSeq, capped + 1]),
    );
    return { rows, hasMore: rows.length > capped, limit: capped };
  }

  /** 把消息行按 message_id 组装成带片段的对象；一次 IN 查询避免 N+1。 */
  function hydrate(raw: RawMessage[]): Array<MessageRow & { parts: PartRow[] }> {
    if (raw.length === 0) return [];

    const ids = raw.map((m) => m.id);
    const placeholders = ids.map(() => "?").join(",");
    const parts = allRows<RawPart>(
      db,
      `SELECT * FROM message_parts WHERE message_id IN (${placeholders}) ORDER BY ordinal ASC`,
      ...ids,
    );

    const byMessage = new Map<string, PartRow[]>();
    for (const p of parts) {
      const list = byMessage.get(p.message_id) ?? [];
      list.push(toPart(p));
      byMessage.set(p.message_id, list);
    }

    return raw.map((m) => ({ ...toMessage(m), parts: byMessage.get(m.id) ?? [] }));
  }

  function latestActiveCompaction(sessionId: string, beforeSeq?: number): ActiveCompaction | null {
    const rows = allRows<{ id: string; content: string; seq: number }>(
      db,
      `SELECT p.id, p.content, m.seq FROM message_parts p
         JOIN messages m ON m.id = p.message_id
        WHERE m.session_id = ? AND p.kind = 'compaction' ${beforeSeq === undefined ? "" : "AND m.seq <= ?"}
          AND CASE WHEN json_valid(p.content) THEN json_type(p.content, '$.superseded') IS NOT 'true' ELSE 0 END
        ORDER BY m.seq DESC, p.ordinal DESC`,
      ...(beforeSeq === undefined ? [sessionId] : [sessionId, beforeSeq]),
    );
    for (const row of rows) {
      const payload = parseCompactionPayload(row.content);
      if (payload !== null) return { ...row, payload };
    }
    return null;
  }

  return {
    latestActiveCompaction,

    getPartBySession(sessionId: string, partId: string): PartRow | null {
      const row = getRow<RawPart>(
        db,
        `SELECT p.* FROM message_parts p JOIN messages m ON m.id = p.message_id
          WHERE m.session_id = ? AND p.id = ?`,
        sessionId,
        partId,
      );
      return row ? toPart(row) : null;
    },

    setCompactionContent(partId: string, expectedContent: string, content: string): boolean {
      return db.prepare("UPDATE message_parts SET content = ? WHERE id = ? AND kind = 'compaction' AND content = ?")
        .run(content, partId, expectedContent).changes === 1;
    },

    replaceCompaction(input: {
      sessionId: string;
      messageId: string;
      payload: CompactionPayload;
      expected: { id: string; content: string } | null;
    }): { part: PartRow; superseded: PartRow[] } | null {
      db.exec("BEGIN IMMEDIATE");
      try {
        const current = latestActiveCompaction(input.sessionId);
        const target = getRow<{ seq: number }>(db, "SELECT seq FROM messages WHERE session_id = ? AND id = ?", input.sessionId, input.messageId);
        if (
          target === undefined ||
          (current !== null && current.seq > target.seq) ||
          current?.id !== input.expected?.id ||
          current?.content !== input.expected?.content
        ) {
          db.exec("ROLLBACK");
          return null;
        }
        const superseded = allRows<RawPart>(
          db,
          `UPDATE message_parts SET content = json_set(content, '$.superseded', json('true'))
            WHERE kind = 'compaction' AND message_id IN (SELECT id FROM messages WHERE session_id = ?)
              AND CASE WHEN json_valid(content) THEN
                json_type(content) = 'object' AND json_type(content, '$.superseded') IS NOT 'true'
              ELSE 0 END
            RETURNING *`,
          input.sessionId,
        );
        const part = this.appendPart({ messageId: input.messageId, kind: "compaction", content: JSON.stringify(input.payload) });
        db.exec("COMMIT");
        return { part, superseded: superseded.map(toPart) };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    /**
     * 全文搜索现在走哪条路（fts5 / like）。
     *
     * 给健康检查用：某些 SQLite 构建没有 FTS5，那时会静默退化成 LIKE 全表扫，
     * 10 万条之后会明显变慢。把模式报出来，用户与我们都不用去猜"为什么搜索变卡了"。
     * 只读——真正的探测/建表仍发生在第一次搜索里（见 search.ts 的 resolveMode）。
     */
    searchMode: (): "fts5" | "like" => {
      /*
       * 健康检查专用：**绝不能因为库被锁住而卡住**。
       *
       * 第一次读 mode 会查 `message_search_queue` 与 `pragma_module_list`——是库操作。
       * 而健康检查是渲染器探活唯一的快速通道：库被别的进程锁住时（崩溃测试里就有
       * 一个用例故意 `BEGIN IMMEDIATE`），这次查询要等满 busy_timeout，
       * 健康检查超时 → 界面判定"离线" → 消息进排队队列发不出去。
       * 用户看到的是一句"未连接"，而真相是"库被锁了、但网络好得很"。
       *
       * 所以这里吞掉异常并退回 like：报错只是让徽标说"走的是全表扫"，
       * 而阻塞会让整个界面以为断网。宁可少报一点，也不能堵。
       */
      try {
        return searchIndex.mode;
      } catch {
        return "like";
      }
    },

    /**
     * 索引状态：模式 + 存量回填进度（见 search.ts 的 indexState）。
     *
     * 健康检查只要模式（searchMode）；进度是宿主启动预热与测试的观察点——
     * 没有它，测试只能靠"等一会儿再看看"来猜回填跑完没有。
     *
     * 类型写成结构而不是 import 那两个类型名：本包的入口（index.ts）没有重新导出它们，
     * 而 repo 的返回类型会被宿主 build 的 d.ts 引用——按名字引用一个不对外暴露的类型，
     * 声明生成会报 "has or is using name ... but cannot be named"。
     */
    indexState: (): { mode: "fts5" | "like"; warmup: "pending" | "running" | "done" } =>
      searchIndex.indexState(),

    /**
     * 推一批回填，返回这一轮的进度。
     *
     * 只给宿主预热用：怎么分批、批间怎么让出事件循环由调用方决定
     * （宿主在启动后空闲时一批一批推，见 host 的 warmUpSearchIndex）。
     */
    syncSearchIndex: (options?: {
      batchSize?: number;
      maxBatches?: number;
    }): { done: boolean; remaining: number } => searchIndex.sync(options),

    /**
     * 追加一条消息；同一 clientMessageId 重复调用返回既有消息（幂等）。
     *
     * seq 用 INSERT ... SELECT COALESCE(MAX(seq),0)+1 单语句算，不再先查再插。
     *
     * 为什么不是先 SELECT 再 INSERT：单进程里 append 是同步函数，两步之间没有 await 点，
     * 事件循环不会切走，本来就不会撞号。但那个"本来"只成立于单进程——ADR-0012 允许多窗口、
     * dev:host CLI 也可能和桌面端共用同一个库文件，跨进程时"读 MAX 再写"就跨了事务边界，
     * 两个连接读到同一个 MAX 会撞上 UNIQUE(session_id, seq) 直接抛错。
     * 单语句把读和写压进一条 SQL，SQLite 自己保证原子，多进程下也不会撞。
     *
     * 事务仍然要开：sessions.updated_at 得和消息一起落。调用方不能在已经开着事务的情况下
     * 调它——db.exec("BEGIN") 会抛 "cannot start a transaction within a transaction"。
     * 现在没有这样的调用方（append 只从 HTTP 处理器与测试里调，都在事务之外）。
     */
    append(input: {
      sessionId: string;
      role: Role;
      clientMessageId?: string | null;
      /** 群聊里的作者；用户消息不传 */
      authorAgentId?: string | null;
      /** 只给委派出来的回复：发起委派的同事；普通回复不传 */
      delegatedByAgentId?: string | null;
      /** 委派时的那句交办原文；普通回复不传 */
      delegationReason?: string | null;
      /** Skill expansion snapshot; present only for an explicit invocation. */
      skillId?: string | null;
      skillBody?: string | null;
      skillAgentIds?: readonly string[];
    }): { message: MessageRow; created: boolean } {
      if (input.clientMessageId) {
        const existing = getRow<RawMessage>(
          db,
          "SELECT * FROM messages WHERE session_id = ? AND client_message_id = ?",
          input.sessionId,
          input.clientMessageId,
        );
        if (existing) return { message: toMessage(existing), created: false };
      }

      const now = Date.now();
      const id = newId();
      const clientMessageId = input.clientMessageId ?? null;
      const authorAgentId = input.authorAgentId ?? null;
      const delegatedByAgentId = input.delegatedByAgentId ?? null;
      const delegationReason = input.delegationReason ?? null;
      const skillId = input.skillId ?? null;
      const skillBody = input.skillBody ?? null;
      const serializedSkillAgentIds = JSON.stringify(input.skillAgentIds ?? []);

      db.exec("BEGIN");
      try {
        // 会话没有消息时 MAX(seq) 是 NULL，COALESCE 兜成 0 → 第一条 seq=1
        const inserted = db
          .prepare(
            `INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, delegated_by_agent_id, delegation_reason, created_at, skill_id, skill_body, skill_agent_ids)
             SELECT ?, ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?
               FROM messages WHERE session_id = ?
             RETURNING seq`,
          )
          .get(
            id,
            input.sessionId,
            input.role,
            clientMessageId,
            authorAgentId,
            delegatedByAgentId,
            delegationReason,
            now,
            skillId,
            skillBody,
            serializedSkillAgentIds,
            input.sessionId,
          ) as
          | { seq: number }
          | undefined;
        // 写成功却拿不到 seq 是不可能的；真发生了说明语句被改坏，不能拿一个编出来的 seq 继续
        if (inserted === undefined) {
          throw new Error(`消息插入没有返回 seq（会话 ${input.sessionId}）`);
        }
        db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
        db.exec("COMMIT");
        return {
          message: {
            id,
            sessionId: input.sessionId,
            role: input.role,
            seq: inserted.seq,
            clientMessageId,
            authorAgentId,
            delegatedByAgentId,
            delegationReason,
            createdAt: now,
            completedAt: null,
            skillId,
            skillBody,
            skillAgentIds: input.skillAgentIds === undefined ? [] : [...input.skillAgentIds],
          },
          created: true,
        };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    /**
     * 追加片段并返回片段 id；流式场景由调用方逐个 delta 追加。
     *
     * ordinal 与 messages.seq 是同一个坑（UNIQUE(message_id, ordinal) + 先读后写），
     * 用同一种单语句原子写法，理由见 append 的注释。
     */
    appendPart(input: {
      messageId: string;
      kind: PartKind;
      content?: string;
    }): PartRow {
      const id = newId();
      const content = input.content ?? "";
      const createdAt = Date.now();
      const inserted = db
        .prepare(
          `INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at)
           SELECT ?, ?, ?, COALESCE(MAX(ordinal), 0) + 1, ?, ?
             FROM message_parts WHERE message_id = ?
           RETURNING ordinal`,
        )
        .get(id, input.messageId, input.kind, content, createdAt, input.messageId) as
        | { ordinal: number }
        | undefined;
      if (inserted === undefined) {
        throw new Error(`片段插入没有返回 ordinal（消息 ${input.messageId}）`);
      }
      return { id, messageId: input.messageId, kind: input.kind, ordinal: inserted.ordinal, content, createdAt };
    },

    /** 流式增量：把 delta 追加到已有片段。 */
    appendToPart(partId: string, delta: string): void {
      runStatement(db, "UPDATE message_parts SET content = content || ? WHERE id = ?", delta, partId);
    },

    /** 覆盖片段内容。工具卡从"运行中"变成"已完成"用它。 */
    setPartContent(partId: string, content: string): void {
      runStatement(db, "UPDATE message_parts SET content = ? WHERE id = ?", content, partId);
    },

    /**
     * 改片段类型。
     *
     * 只给"工具轮里的旁白"用：同一轮里既有正文又有工具调用时，那段文字是过程不是回答，
     * 落库时归到 reasoning（见 host 的 streamRound）。片段内容不动——它还是模型当初
     * 吐出来的那几个字，只是展示位置从正文挪进「思考过程」。
     */
    setPartKind(partId: string, kind: PartKind): void {
      runStatement(db, "UPDATE message_parts SET kind = ? WHERE id = ?", kind, partId);
    },

    /**
     * 所有 attachment 片段的原文（用来算"哪些图片还被引用着"）。
     *
     * 为什么不把这个口子开成"让宿主直接查库"：宿主拿到的是一组仓储、没有 db 句柄，
     * 那层边界一破，"顺手下条 SQL"就会到处长出来。
     *
     * 倒序 + 上限：附件片段本来就是少数，真撞到上限时**宁可漏算最近的**——
     * 少算一张等于多留一张图，不会误删还在用的那张。
     */
    listAttachmentContents(limit = 20_000): string[] {
      const rows = allRows<{ content: string }>(
        db,
        "SELECT content FROM message_parts WHERE kind = 'attachment' ORDER BY rowid DESC LIMIT ?",
        limit,
      );
      return rows.map((row) => row.content);
    },

    /**
     * 会话历史（含片段），按 seq 正序。
     *
     * beforeSeq 是"只看到这一条为止"的截断点（**含这一条**）。两个调用方都要它：
     * - 群聊：一条用户消息并发唤醒多只 Bot，每只只能看到本轮之前的历史，否则先开始的
     *   那只写进库的半截回复会被后开始的那只当成完整发言接着编；
     * - 重新生成：上下文只能截到那条用户消息为止，失败留下的半截回复不能喂回去。
     * 上界取"含"是因为那条用户消息本身必须留在上下文里。
     */
    listBySession(
      sessionId: string,
      limit = 100,
      beforeSeq?: number,
    ): Array<MessageRow & { parts: PartRow[] }> {
      const page = selectPage(sessionId, limit, beforeSeq, true);
      return hydrate(page.rows.slice(0, page.limit).toReversed());
    },

    /**
     * 会话当前的最大 seq（一条消息都没有时是 0）。
     *
     * 群聊的委派波次用它当上下文上界：每一波开始前取一次，被委派者才看得到
     * 交办它的那条回复，又看不到同波其他人正在写的半截输出。
     * 不要让宿主自己拼 SQL——"哪条消息算这一波的边界"只该有一个定义。
     */
    latestSeq(sessionId: string): number {
      const row = getRow<{ seq: number | null }>(
        db,
        "SELECT MAX(seq) AS seq FROM messages WHERE session_id = ?",
        sessionId,
      );
      return row?.seq ?? 0;
    },

    /**
     * 这条用户消息之后有几条**已完成**的助手回复（可以按作者过滤）。
     *
     * seq 是会话内单调的，比用 created_at 判先后可靠：同一毫秒落库的两条消息
     * 时间戳相同，比时间会漏判。
     *
     * 为什么返回数量而不是布尔：群聊里一条用户消息要唤醒多只 Bot，重试的判据是
     * "该回的人是不是都回完了"，不是"有没有人回过"。一只答完、两只失败时用布尔
     * 判会得到"已经有回复了"，用户就只能看着半场回复干瞪眼。
     */
    countCompletedAssistantAfter(sessionId: string, seq: number, authorAgentId?: string | null): number {
      const row = getRow<{ n: number }>(
        db,
        authorAgentId === undefined || authorAgentId === null
          ? `SELECT COUNT(*) AS n FROM messages
              WHERE session_id = ? AND role = 'assistant' AND seq > ? AND completed_at IS NOT NULL`
          : `SELECT COUNT(*) AS n FROM messages
              WHERE session_id = ? AND role = 'assistant' AND seq > ? AND completed_at IS NOT NULL
                AND author_agent_id = ?`,
        ...(authorAgentId === undefined || authorAgentId === null
          ? [sessionId, seq]
          : [sessionId, seq, authorAgentId]),
      );
      return row?.n ?? 0;
    },

    /** 回合收尾时记一笔。条件里排除已完成的，重放/重复收尾不会覆盖第一次的时间。 */
    markCompleted(messageId: string): void {
      runStatement(
        db,
        "UPDATE messages SET completed_at = ? WHERE id = ? AND completed_at IS NULL",
        Date.now(),
        messageId,
      );
    },

    /**
     * 上次进程死在工具调用中间时剩下的"运行中"工具卡（启动修补用）。
     *
     * 只捞"自己说自己在跑"的片段，**不判断该不该修**：挂着断点的回合是真的停在
     * 那里等用户点审批，那张卡的"运行中"是事实。归属判定留给宿主（crash-safety），
     * 仓库这边多一条对 journal 的依赖就是两个模块互相牵着走。
     *
     * 只扫未完成消息：一条已经记了 completed_at 的回复里不可能还有没跑完的调用
     * （finish 先改卡片再收尾），把它算进来只会在大库上白扫一遍。
     */
    listStuckToolParts(): Array<{ id: string; messageId: string; sessionId: string; content: string }> {
      const rows = allRows<{ id: string; message_id: string; session_id: string; content: string }>(
        db,
        `SELECT p.id AS id, p.message_id AS message_id, m.session_id AS session_id, p.content AS content
           FROM message_parts p
           JOIN messages m ON m.id = p.message_id
          WHERE p.kind = 'tool_call' AND m.completed_at IS NULL AND p.content LIKE '%running%'`,
      );
      return rows.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        sessionId: row.session_id,
        content: row.content,
      }));
    },

    /**
     * 游标分页：取 seq < beforeSeq 的最近 limit 条，按 seq 升序返回。
     *
     * 首页不传 beforeSeq，取最近一页；再往前翻用上一页第一条的 seq（**不含**它，
     * 否则每次翻页都会把上一页的第一条重复显示一遍）。
     * 用 limit+1 判断 hasMore，不额外 COUNT——长会话上 COUNT 也要扫一遍索引。
     */
    listBySessionPage(
      sessionId: string,
      options: { beforeSeq?: number; limit: number },
    ): MessagePage {
      const page = selectPage(sessionId, options.limit, options.beforeSeq);
      return { messages: hydrate(page.rows.slice(0, page.limit).toReversed()), hasMore: page.hasMore };
    },

    /**
     * 按 id 取一条消息连同片段。
     *
     * 两个调用方：重启恢复要从用户消息里读回原始文本；重试接口要校验
     * "这条是哪个会话的用户消息、原文是什么"。
     */
    get(id: string): (MessageRow & { parts: PartRow[] }) | null {
      const raw = getRow<RawMessage>(db, "SELECT * FROM messages WHERE id = ?", id);
      if (!raw) return null;
      return hydrate([raw])[0] ?? null;
    },

    /**
     * 全文搜消息正文。
     *
     * 只搜 kind='text'：reasoning 是模型的过程草稿、工具卡里是参数 JSON，
     * 把它们算进结果只会让"我记得它说过什么"变成一堆噪声。
     * 已归档的会话不参与：用户已经把那个对话删了，搜索结果再把它捞回来很惊吓。
     *
     * 两条路，结果结构一样：
     * - FTS5 索引（search.ts）：短语匹配，中文能搜任意子串，10 万条量级不再线性外推
     * - LIKE 全表扫：没有 FTS5 的构建；查询里一个可检索的字都没有（纯标点——
     *   标点不进索引，硬查只会得到"没找到"，而用户明明记得那句话里有它）；
     *   以及存量还没回填完（索引不完整，见下面的 complete 判定）。
     *
     * 两条路的查询形状现在也是同一个（见 search.ts 的 collectHits）：**先取一个候选窗口、
     * 只对窗口去重排序**，而不是"把全部命中聚起来再截前 20 条"。界面一屏就 20 条，
     * 聚合全部命中的成本是 O(命中数)（2.5 万条命中要 150–198ms），窗口是 O(20 上下)。
     * 代价写在明面上：**不报"命中总数"**——为了一个没人看的数字去扫完 2.5 万条，
     * 等于把刚省下的 200ms 又花回去，而界面只有一列结果、没有"N 条"这种东西；
     * 真要显示总数，那时再单独加一次 COUNT（MATCH 的 COUNT 只要 7–10ms，是另一件事）。
     */
    search(input: { agentId: string; query: string; limit: number }): SearchHitRow[] {
      // NaN 会被绑成 NULL，LIMIT NULL 等于不限量（同一个坑历史接口踩过）
      const limit = Number.isFinite(input.limit) ? Math.max(1, Math.trunc(input.limit)) : 20;
      const plan = planMatch(input.query);

      if (plan !== null && searchIndex.mode === "fts5") {
        /**
         * 先刷索引再查：队列里是"上次以来改过的正文"，
         * 不刷就会搜到一个已经把内容改掉的旧索引。
         *
         * 但**只刷一批**：升级后的存量（10 万条要 2 秒）不在这里付账，
         * 那是宿主启动后空闲时一批一批刷掉的事（见 host 的 warmUpSearchIndex）。
         * 平时队列里只有"刚改过的那几条"，一批就刷干净了，性能与改造前一样。
         */
        let complete = false;
        try {
          complete = searchIndex.sync({ maxBatches: 1 }).done;
        } catch {
          // 回填出错（库被锁、队列表坏掉）：这一次退回 LIKE。
          // 搜索是用户每天都在用的东西，不能因为索引坏掉就整个接口报错
          complete = false;
        }

        /*
         * 队列还有剩 ⇒ 索引不完整。这时绝不能拿它去查：
         * "索引里没有"与"库里没有"在界面上都是同一句"没找到"，
         * 而用户明明记得那句话——静默丢结果是最坏的一种错。
         * 整体退回 LIKE：与改造前行为完全一致，只是慢一点，但一条都不少。
         */
        if (complete) {
          return searchIndex.query({ agentId: input.agentId, match: plan.match, limit }).map((r) => ({
            sessionId: r.sessionId,
            agentId: r.agentId,
            title: r.title,
            messageId: r.messageId,
            role: r.role,
            ...makeSnippet(r.content, plan.terms),
            authorAgentId: r.authorAgentId,
            createdAt: r.createdAt,
          }));
        }
      }

      /*
       * 降级路径同样走"窗口 + 早停"，别让它成为新的慢路径。
       *
       * 旧写法是 10 万行全表扫完再 GROUP BY + ORDER BY：宽命中 161ms、窄命中 94ms。
       * 现在从 message_parts 的 rowid 倒着扫（物理顺序，扫描器走到 LIMIT 就停），
       * 凑够窗口就交给 collectHits 聚合——宽命中 1.3ms。
       * LIKE 的前缀通配注定走不了索引：一条都不命中时仍要扫完整张表（77ms），
       * 这是 LIKE 的地板，与改造前同一量级；它只发生在"真的一条都没有"时。
       */
      const rows = collectHits(
        db,
        {
          sql: `SELECT rowid AS part_rowid
                  FROM message_parts
                 WHERE kind = 'text' AND content LIKE ? ESCAPE '\\'
                 ORDER BY rowid DESC
                 LIMIT ?`,
          params: [`%${escapeLike(input.query)}%`],
        },
        { agentId: input.agentId, limit },
      );
      return rows.map((r) => ({
        sessionId: r.sessionId,
        agentId: r.agentId,
        title: r.title,
        messageId: r.messageId,
        role: r.role,
        // LIKE 是整句当模式（%a b%），片段定位与高亮也按整句算，不切词
        ...makeSnippet(r.content, [input.query]),
        authorAgentId: r.authorAgentId,
        createdAt: r.createdAt,
      }));
    },
  };
}
