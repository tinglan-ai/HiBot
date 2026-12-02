import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir, migrate } from "../src/index.js";
import { createMessagesRepo } from "../src/messages.js";
import { createSearchIndex } from "../src/search.js";
import { createSessionsRepo } from "../src/sessions.js";

/**
 * 0032 的「带数据老库升级」用例。
 *
 * 这条迁移不是加列，是**重建 message_parts 表**：先把行搬进 _new、删旧表、改回名字，
 * 再丢掉 message_search 虚表（重建会换 rowid，旧 rowid 会指向别的片段），最后按
 * kind='text' 重新灌回填队列。全新库上这一切都被空表掩盖——单测全绿也说明不了
 * 存量数据还在。所以必须造一个真有数据、停在 31 的库，再升上来。
 *
 * 断言四条：行不丢、kind 不变、搜索还能命中、compaction 才终于写得进去。
 */
describe("迁移 0032：带数据老库升级", () => {
  it("停在 31 的老库升上来后：行不丢、搜索可命中、compaction 写得进", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-migrations-32-"));
    const oldDir = join(dir, "migrations-31");
    const dbPath = join(dir, "hibot.db");
    try {
      // 把 0001–0031 复制出去，先用它们在真库里升到 31
      const files = readdirSync(defaultMigrationsDir()).filter(
        (file) => /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0, 4)) <= 31,
      );
      expect(files).toHaveLength(31);
      mkdirSync(oldDir, { recursive: true });
      for (const file of files) copyFileSync(join(defaultMigrationsDir(), file), join(oldDir, file));

      const db = openDb(dbPath);
      try {
        expect(migrate(db, oldDir).to).toBe(31);

        // 造存量：一个会话、两条消息、三种 part（含一条空正文，它不该进回填队列）
        db.exec("INSERT INTO sessions (id, agent_id, created_at, updated_at) VALUES ('old-session', 'a', 1, 1)");
        db.exec("INSERT INTO messages (id, session_id, role, seq, created_at, completed_at) VALUES ('old-m1', 'old-session', 'user', 1, 1, NULL)");
        db.exec("INSERT INTO messages (id, session_id, role, seq, created_at, completed_at) VALUES ('old-m2', 'old-session', 'assistant', 2, 2, NULL)");
        db.exec("INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES ('old-p1', 'old-m1', 'text', 1, '今天中午吃的是牛肉汉堡', 1)");
        db.exec("INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES ('old-p2', 'old-m2', 'reasoning', 1, '思考过程', 2)");
        db.exec("INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES ('old-p3', 'old-m2', 'text', 2, '牛肉汉堡配可乐', 2)");

        // 升级
        const result = migrate(db, defaultMigrationsDir());
        expect(result.applied).toContain("0032_compaction_part.sql");
        expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(33);

        // 1) 行一条不丢，内容与 kind 原样
        const parts = db
          .prepare("SELECT id, kind, content FROM message_parts ORDER BY id")
          .all() as Array<{ id: string; kind: string; content: string }>;
        expect(parts).toEqual([
          { id: "old-p1", kind: "text", content: "今天中午吃的是牛肉汉堡" },
          { id: "old-p2", kind: "reasoning", content: "思考过程" },
          { id: "old-p3", kind: "text", content: "牛肉汉堡配可乐" },
        ]);

        // 2) 回填队列按 kind='text' 且正文非空重灌：两条正文，reasoning 与空正文不进
        const queued = db.prepare("SELECT COUNT(*) AS n FROM message_search_queue").get() as { n: number };
        expect(queued.n).toBe(2);

        // 3) 搜索仍然命中（索引刷完之后走 FTS，队列没刷空走 LIKE，两条都要对）
        const messages = createMessagesRepo(db);
        expect(createSessionsRepo(db).get("old-session")?.id).toBe("old-session");
        const beforeWarmup = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
        expect(beforeWarmup.map((hit) => hit.messageId).toSorted()).toEqual(["old-m1", "old-m2"]);

        const index = createSearchIndex(db);
        for (let round = 0; round < 10; round += 1) {
          if (index.sync().done) break;
        }
        expect(index.indexState().warmup).toBe("done");
        const afterWarmup = messages.search({ agentId: "a", query: "汉堡", limit: 20 });
        expect(afterWarmup.map((hit) => hit.messageId).toSorted()).toEqual(["old-m1", "old-m2"]);

        // 4) 重建后的 CHECK 才允许 compaction：这才是这条迁移存在的理由
        const compaction = messages.appendPart({
          messageId: "old-m2",
          kind: "compaction",
          content: JSON.stringify({ foldedCount: 1, summary: "摘要" }),
        });
        expect(compaction.kind).toBe("compaction");
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
