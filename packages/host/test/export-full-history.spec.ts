import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost } from "./helpers.js";

/**
 * 导出必须是**完整**历史（审计 2026-11-15）。
 *
 * 旧实现是 `messages.listBySession(id, 10_000)`——那个接口取的是**最近** 10000 条，
 * 更早的消息无声消失，而导出的 Markdown 看起来和完整版一模一样，用户以为拿走了全部。
 * 数据都在库里，没有任何理由截断；上限只用来防止几十万条一口气进内存。
 */

/** 直接插行而不是走 append：一万条要走一万次事务，测试慢到没人愿意跑 */
function seedMessages(
  db: ReturnType<typeof makeHost>["db"],
  sessionId: string,
  total: number,
  withParts: boolean,
): void {
  const now = Date.now();
  db.exec("BEGIN");
  try {
    for (let i = 1; i <= total; i += 1) {
      const id = `seed-${String(i).padStart(6, "0")}`;
      db.prepare(
        "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
      ).run(id, sessionId, i % 2 === 1 ? "user" : "assistant", i, i % 2 === 0 ? "default" : null, now + i);
      if (!withParts) continue;
      db.prepare(
        "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
      ).run(`part-${id}`, id, `第 ${i} 条正文`, now + i);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

describe("导出完整历史", () => {
  it("一万零一条消息：最早那条也在导出里", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    seedMessages(db, sessionId, 10_001, true);

    const res = await app.request(`/v1/sessions/${sessionId}/export`, { headers: auth });
    expect(res.status).toBe(200);
    const md = await res.text();
    // 旧实现只取最近 10000 条，第 1 条正好被切掉——这条断言就是那个 bug 的探针
    expect(md, "最早那条不能被静默丢掉").toContain("第 1 条正文");
    expect(md).toContain("第 10001 条正文");
    // 一万条都真的写进去了，而不是只补了个头
    expect(md.match(/\*\*你\*\*：第 \d+ 条正文/gu)?.length).toBe(5_001);
    db.close();
  }, 60_000);

  it("超过上限时，Markdown 顶部明确说明只导出了一部分", async () => {
    const { app, db } = makeHost();
    const sessionId = await createSession(app);
    // 十万零一条：不写正文（渲染成 null 块被跳过），只测上限这条分支
    seedMessages(db, sessionId, 100_001, false);

    const res = await app.request(`/v1/sessions/${sessionId}/export`, { headers: auth });
    expect(res.status).toBe(200);
    const md = await res.text();
    expect(md, "截断必须写在文件里，不能只活在心里").toContain("只导出了最近");
    expect(md).toContain("100000");
    db.close();
  }, 120_000);
});
