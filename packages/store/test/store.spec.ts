import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSessionsRepo } from "../src/sessions.js";

const MIGRATIONS = resolve(__dirname, "../migrations");

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hibot-store-"));
  db = openDb(join(dir, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("迁移", () => {
  // 不硬编码版本号：每加一个迁移就要改测试，等于测试在阻止演进
  const migrationFiles = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .toSorted();
  // 版本号可能因为并行分支留空洞（比如 0011 被别的分支占用、本分支直接用 0012），
  // 所以最新版本取最大编号而不是文件个数——后者会把"合法的跳号"判成错误。
  const latestVersion = Math.max(...migrationFiles.map((f) => Number(f.slice(0, 4))));

  it("从空库迁到最新版本", () => {
    const result = migrate(db, MIGRATIONS);
    expect(result.from).toBe(0);
    expect(result.to).toBe(latestVersion);
    expect(result.applied).toEqual(migrationFiles);
  });

  it("重复执行是幂等的", () => {
    migrate(db, MIGRATIONS);
    const again = migrate(db, MIGRATIONS);
    expect(again.applied).toEqual([]);
    expect(again.to).toBe(again.from);
  });
});

describe("会话", () => {
  it("创建后能按 agent 列出，按 updated_at 倒序", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const a = sessions.create({ agentId: "agent-1", title: "第一个" });
    const b = sessions.create({ agentId: "agent-1", title: "第二个" });

    const list = sessions.list("agent-1");
    expect(list.map((s) => s.id)).toEqual([b.id, a.id]);
  });

  it("rename 改标题但不碰 updated_at（改名不算活跃）", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const old = sessions.create({ agentId: "agent-1" });
    const recent = sessions.create({ agentId: "agent-1" });

    // 手动把 old 的 updated_at 压到很久以前：断言不依赖两次 create 的时间差
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(1_000, old.id);
    sessions.rename(old.id, "上个季度那个话题");

    const renamed = sessions.get(old.id);
    expect(renamed?.title).toBe("上个季度那个话题");
    // 真正要守的：改名不会把它从列表底部顶上来
    expect(renamed?.updatedAt).toBe(1_000);
    expect(sessions.list("agent-1").map((s) => s.id)).toEqual([recent.id, old.id]);
  });

  it("renameIfUntitled 只填空标题：手动改名后并发到达的自动标题不能覆盖", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const manual = sessions.create({ agentId: "agent-1" });
    // 固定 updated_at，顺带证明条件改名不会把会话顶到列表前面
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(1_000, manual.id);
    sessions.rename(manual.id, "我手动改的名字");

    expect(sessions.renameIfUntitled(manual.id, "迟到的首条消息")).toBe(false);
    expect(sessions.get(manual.id)?.title).toBe("我手动改的名字");
    expect(sessions.get(manual.id)?.updatedAt).toBe(1_000);

    // 空标题与占位标题仍可被自动起名
    const blank = sessions.create({ agentId: "agent-1" });
    expect(sessions.renameIfUntitled(blank.id, "自动起的名字")).toBe(true);
    expect(sessions.get(blank.id)?.title).toBe("自动起的名字");

    const placeholder = sessions.create({ agentId: "agent-1", title: "新对话" });
    expect(sessions.renameIfUntitled(placeholder.id, "也是自动起的")).toBe(true);
    expect(sessions.get(placeholder.id)?.title).toBe("也是自动起的");
  });
});

/** 造 count 条带正文的消息：分页断言只关心 seq 与顺序 */
function seedMessages(sessionId: string, count: number): void {
  const messages = createMessagesRepo(db);
  for (let i = 0; i < count; i += 1) {
    const m = messages.append({ sessionId, role: i % 2 === 0 ? "user" : "assistant" }).message;
    messages.appendPart({ messageId: m.id, kind: "text", content: `第 ${m.seq} 条` });
  }
}

describe("消息", () => {
  it("seq 在会话内单调递增，且跨会话独立", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s1 = sessions.create({ agentId: "a" });
    const s2 = sessions.create({ agentId: "a" });

    expect(messages.append({ sessionId: s1.id, role: "user" }).message.seq).toBe(1);
    expect(messages.append({ sessionId: s1.id, role: "assistant" }).message.seq).toBe(2);
    expect(messages.append({ sessionId: s2.id, role: "user" }).message.seq).toBe(1);
  });

  it("同一 clientMessageId 重复提交不会制造重复消息（幂等）", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });

    const first = messages.append({ sessionId: s.id, role: "user", clientMessageId: "c-1" });
    const second = messages.append({ sessionId: s.id, role: "user", clientMessageId: "c-1" });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.message.id).toBe(first.message.id);
    expect(messages.listBySession(s.id)).toHaveLength(1);
  });

  it("片段按 ordinal 有序，增量追加到同一片段", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const m = messages.append({ sessionId: s.id, role: "assistant" }).message;

    const part = messages.appendPart({ messageId: m.id, kind: "text" });
    messages.appendToPart(part.id, "你好");
    messages.appendToPart(part.id, "，世界");

    const loaded = messages.listBySession(s.id);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.parts).toHaveLength(1);
    expect(loaded[0]?.parts[0]?.content).toBe("你好，世界");
  });

  it("删除会话级联删除消息与片段", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const m = messages.append({ sessionId: s.id, role: "user" }).message;
    messages.appendPart({ messageId: m.id, kind: "text", content: "x" });

    db.prepare("DELETE FROM sessions WHERE id = ?").run(s.id);
    expect(messages.listBySession(s.id)).toHaveLength(0);
    const parts = db.prepare("SELECT COUNT(*) AS n FROM message_parts").get() as { n: number };
    expect(parts.n).toBe(0);
  });

  describe("游标分页", () => {
    it("首页取最近 limit 条，按 seq 升序，hasMore 用 limit+1 判断", () => {
      migrate(db, MIGRATIONS);
      const sessions = createSessionsRepo(db);
      const s = sessions.create({ agentId: "a" });
      seedMessages(s.id, 10);

      const messages = createMessagesRepo(db);
      const page = messages.listBySessionPage(s.id, { limit: 3 });
      expect(page.messages.map((m) => m.seq)).toEqual([8, 9, 10]);
      expect(page.hasMore).toBe(true);
      // 片段一起带回来，否则界面要再逐条拉一次
      expect(page.messages[0]?.parts[0]?.content).toBe("第 8 条");
    });

    it("beforeSeq 取严格更早的一页；到最老一页 hasMore=false", () => {
      migrate(db, MIGRATIONS);
      const sessions = createSessionsRepo(db);
      const s = sessions.create({ agentId: "a" });
      seedMessages(s.id, 10);
      const messages = createMessagesRepo(db);

      const middle = messages.listBySessionPage(s.id, { beforeSeq: 8, limit: 3 });
      expect(middle.messages.map((m) => m.seq)).toEqual([5, 6, 7]);
      expect(middle.hasMore).toBe(true);

      // beforeSeq=3：只要 seq < 3 的两条，不足 limit 说明到头了
      const oldest = messages.listBySessionPage(s.id, { beforeSeq: 3, limit: 3 });
      expect(oldest.messages.map((m) => m.seq)).toEqual([1, 2]);
      expect(oldest.hasMore).toBe(false);
    });

    it("beforeSeq 越界：小于等于 1 得空页；大于最大值等于最新页", () => {
      migrate(db, MIGRATIONS);
      const sessions = createSessionsRepo(db);
      const s = sessions.create({ agentId: "a" });
      seedMessages(s.id, 5);
      const messages = createMessagesRepo(db);

      const below = messages.listBySessionPage(s.id, { beforeSeq: 1, limit: 3 });
      expect(below.messages).toEqual([]);
      expect(below.hasMore).toBe(false);

      const above = messages.listBySessionPage(s.id, { beforeSeq: 999, limit: 3 });
      expect(above.messages.map((m) => m.seq)).toEqual([3, 4, 5]);
      expect(above.hasMore).toBe(true);
    });

    it("limit 超过总数时全给且 hasMore=false；空会话返回空页", () => {
      migrate(db, MIGRATIONS);
      const sessions = createSessionsRepo(db);
      const empty = sessions.create({ agentId: "a" });
      const messages = createMessagesRepo(db);

      expect(messages.listBySessionPage(empty.id, { limit: 50 })).toEqual({
        messages: [],
        hasMore: false,
      });

      const s = sessions.create({ agentId: "a" });
      seedMessages(s.id, 4);
      const page = messages.listBySessionPage(s.id, { limit: 50 });
      expect(page.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
      expect(page.hasMore).toBe(false);
    });

    it("旧 listBySession 语义不变：最近 limit 条、升序", () => {
      migrate(db, MIGRATIONS);
      const sessions = createSessionsRepo(db);
      const s = sessions.create({ agentId: "a" });
      seedMessages(s.id, 10);
      const messages = createMessagesRepo(db);
      expect(messages.listBySession(s.id, 3).map((m) => m.seq)).toEqual([8, 9, 10]);
    });
  });
});

describe("会话归档（软删）", () => {
  it("归档只打时间戳：列表里消失，get 仍返回，消息一条不少", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const m = messages.append({ sessionId: s.id, role: "user" }).message;
    messages.appendPart({ messageId: m.id, kind: "text", content: "别删我" });

    expect(sessions.archive(s.id)).toBe(true);

    expect(sessions.list("a")).toHaveLength(0);
    // get 照样返回：调用方要能分清"删了"和"不存在"
    expect(sessions.get(s.id)?.deletedAt).toBeGreaterThan(0);
    expect(messages.listBySession(s.id)).toHaveLength(1);
  });

  it("重复归档返回 false，删除时间不被刷新；不存在的 id 也是 false", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const s = sessions.create({ agentId: "a" });

    expect(sessions.archive(s.id)).toBe(true);
    const first = sessions.get(s.id)?.deletedAt;
    expect(sessions.archive(s.id)).toBe(false);
    expect(sessions.get(s.id)?.deletedAt).toBe(first);
    expect(sessions.archive("ghost")).toBe(false);
  });
});

/** 两个 Bot、两个会话，覆盖"按 Bot 过滤"与"已归档不参与" */
function seedSearch(target: Db) {
  migrate(target, MIGRATIONS);
  const sessions = createSessionsRepo(target);
  const messages = createMessagesRepo(target);
  const mine = sessions.create({ agentId: "a", title: "预算那件事" });
  const other = sessions.create({ agentId: "b", title: "别人的对话" });

  const asked = messages.append({ sessionId: mine.id, role: "user" }).message;
  messages.appendPart({ messageId: asked.id, kind: "text", content: "帮我看看第三季度的\n预算怎么分配" });
  const replied = messages.append({ sessionId: mine.id, role: "assistant" }).message;
  // reasoning 里也有「预算」：它不该产生命中
  messages.appendPart({ messageId: replied.id, kind: "reasoning", content: "用户很在意预算" });
  messages.appendPart({ messageId: replied.id, kind: "text", content: "预算按人头分就行" });

  const elsewhere = messages.append({ sessionId: other.id, role: "user" }).message;
  messages.appendPart({ messageId: elsewhere.id, kind: "text", content: "预算这个话题我也要聊" });

  // 手写 created_at：同一毫秒内追加的两条消息靠时间排不出先后，测的就不是"按时间倒序"了
  target.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(1_000, asked.id);
  target.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(2_000, replied.id);

  return { sessions, messages, mine, other, asked, replied };
}

describe("消息搜索", () => {

  it("用户与助手消息都能命中，带上标题、角色、会话 id，新的在前", () => {
    const { messages, mine, asked, replied } = seedSearch(db);
    const hits = messages.search({ agentId: "a", query: "预算", limit: 20 });

    expect(hits.map((h) => h.messageId)).toEqual([replied.id, asked.id]);
    expect(hits.map((h) => h.role)).toEqual(["assistant", "user"]);
    for (const hit of hits) {
      expect(hit.snippet).toContain("预算");
      expect(hit.title).toBe("预算那件事");
      expect(hit.sessionId).toBe(mine.id);
      expect(hit.agentId).toBe("a");
    }
  });

  it("片段把换行压成空格，列表里一行能显示完", () => {
    const { messages } = seedSearch(db);
    const hit = messages.search({ agentId: "a", query: "预算", limit: 20 }).find((h) => h.role === "user");
    expect(hit?.snippet).not.toContain("\n");
    expect(hit?.snippet).toContain("第三季度的 预算");
  });

  it("只搜正文：reasoning 里的词不算命中", () => {
    const { messages } = seedSearch(db);
    expect(messages.search({ agentId: "a", query: "在意", limit: 20 })).toHaveLength(0);
  });

  it("同一条消息命中多个片段只留一条", () => {
    const { messages, replied } = seedSearch(db);
    // 再给同一个助手消息加一个也含「预算」的正文片段
    messages.appendPart({ messageId: replied.id, kind: "text", content: "预算表明天给你" });

    const hits = messages.search({ agentId: "a", query: "预算", limit: 20 });
    expect(hits.filter((h) => h.messageId === replied.id)).toHaveLength(1);
  });

  it("LIKE 的 % 和 _ 按字面匹配，不会变成通配符", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const percent = messages.append({ sessionId: s.id, role: "user" }).message;
    messages.appendPart({ messageId: percent.id, kind: "text", content: "折扣 100%，别乱花" });
    const plain = messages.append({ sessionId: s.id, role: "user" }).message;
    messages.appendPart({ messageId: plain.id, kind: "text", content: "这句话里没有任何特殊符号" });
    const underscore = messages.append({ sessionId: s.id, role: "user" }).message;
    messages.appendPart({ messageId: underscore.id, kind: "text", content: "变量叫 user_name" });

    // 不转义的话 "%" 模式是 "%%%"，会把三条全捞回来
    expect(messages.search({ agentId: "a", query: "%", limit: 20 })).toHaveLength(1);
    expect(messages.search({ agentId: "a", query: "100%", limit: 20 })[0]?.messageId).toBe(percent.id);
    // "_" 同理：不转义时能匹配任意一个字符
    expect(messages.search({ agentId: "a", query: "_", limit: 20 })).toHaveLength(1);
    expect(messages.search({ agentId: "a", query: "user_name", limit: 20 })[0]?.messageId).toBe(underscore.id);
    // 反斜杠自己也要被转义，否则 "\_" 会被当成"转义符 + 通配符"
    expect(messages.search({ agentId: "a", query: "\\", limit: 20 })).toHaveLength(0);
  });

  it("按 Bot 过滤，只返回这个 Bot 的会话", () => {
    const { messages, other } = seedSearch(db);
    const hits = messages.search({ agentId: "b", query: "预算", limit: 20 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe(other.id);
    expect(hits[0]?.agentId).toBe("b");
  });

  it("已归档的会话不参与搜索", () => {
    const { sessions, messages, mine } = seedSearch(db);
    expect(sessions.archive(mine.id)).toBe(true);
    expect(messages.search({ agentId: "a", query: "预算", limit: 20 })).toHaveLength(0);
  });

  it("limit 生效", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    for (let i = 0; i < 5; i += 1) {
      const m = messages.append({ sessionId: s.id, role: "user" }).message;
      messages.appendPart({ messageId: m.id, kind: "text", content: `第 ${i} 条预算记录` });
    }
    expect(messages.search({ agentId: "a", query: "预算", limit: 2 })).toHaveLength(2);
  });
});

describe("消息完成标记（内联重试的判据）", () => {
  it("新消息默认未完成；markCompleted 只写第一次", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const m = messages.append({ sessionId: s.id, role: "assistant" }).message;
    expect(m.completedAt).toBeNull();
    expect(messages.get(m.id)?.completedAt).toBeNull();

    messages.markCompleted(m.id);
    const first = messages.get(m.id)?.completedAt;
    expect(first).not.toBeNull();
    // 重放/重复收尾不能把时间往后改
    messages.markCompleted(m.id);
    expect(messages.get(m.id)?.completedAt).toBe(first);
  });

  it("只有已完成的 assistant 回复才算数，失败留下的半截不算", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const user = messages.append({ sessionId: s.id, role: "user" }).message;
    const failed = messages.append({ sessionId: s.id, role: "assistant" }).message;
    expect(messages.countCompletedAssistantAfter(s.id, user.seq)).toBe(0);

    messages.markCompleted(failed.id);
    expect(messages.countCompletedAssistantAfter(s.id, user.seq)).toBe(1);
    // 早于这条用户消息的回复不该挡住它
    expect(messages.countCompletedAssistantAfter(s.id, failed.seq)).toBe(0);
  });

  it("计数可以按作者过滤：群聊要按参与者逐个算", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const user = messages.append({ sessionId: s.id, role: "user" }).message;
    const fromA = messages.append({ sessionId: s.id, role: "assistant", authorAgentId: "a" }).message;
    messages.append({ sessionId: s.id, role: "assistant", authorAgentId: "b" });

    messages.markCompleted(fromA.id);
    // 整体只有一条完成
    expect(messages.countCompletedAssistantAfter(s.id, user.seq)).toBe(1);
    // 按作者：a 完成了，b 还没有
    expect(messages.countCompletedAssistantAfter(s.id, user.seq, "a")).toBe(1);
    expect(messages.countCompletedAssistantAfter(s.id, user.seq, "b")).toBe(0);
  });

  it("listBySession 的 maxSeq 只返回这句话及之前的历史", () => {
    migrate(db, MIGRATIONS);
    const sessions = createSessionsRepo(db);
    const messages = createMessagesRepo(db);
    const s = sessions.create({ agentId: "a" });
    const first = messages.append({ sessionId: s.id, role: "user" }).message;
    const second = messages.append({ sessionId: s.id, role: "assistant" }).message;
    messages.append({ sessionId: s.id, role: "user" });

    expect(messages.listBySession(s.id).map((m) => m.id)).toEqual([first.id, second.id, expect.any(String)]);
    expect(messages.listBySession(s.id, 100, first.seq).map((m) => m.id)).toEqual([first.id]);
  });
});
