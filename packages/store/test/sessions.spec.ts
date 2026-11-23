import { describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createSessionsRepo } from "../src/sessions.js";

/**
 * 会话摘要（0025）在库上的行为。
 *
 * 用真实临时库而不是纯单元 mock：这里要验的正是"三列在一条 UPDATE 里一起变形"、
 * "老行升级后仍是没摘要"这类只有真 SQLite 才说得清的事。
 */
function setup(): { db: Db; sessions: ReturnType<typeof createSessionsRepo>; sessionId: string } {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  const sessions = createSessionsRepo(db);
  const session = sessions.create({ agentId: "default" });
  return { db, sessions, sessionId: session.id };
}

/** 列定义（PRAGMA table_info）：验"只加列、带默认值"用的 */
function column(
  db: Db,
  name: string,
): { name: string; type: string; notnull: number; dflt_value: string | null } | undefined {
  const rows = db.prepare("PRAGMA table_info(sessions)").all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
  }>;
  return rows.find((r) => r.name === name);
}

describe("0025：会话摘要三列", () => {
  it("只加列：三列都在，覆盖点非空且默认 0，另外两列可空", () => {
    const { db } = setup();
    const summary = column(db, "summary");
    const covered = column(db, "summary_covered_seq");
    const updated = column(db, "summary_updated_at");

    // 正文允许 NULL —— NULL 就是"还没生成过"，这是读侧唯一的判据
    expect(summary).toMatchObject({ type: "TEXT", notnull: 0 });
    // 覆盖点必须 NOT NULL DEFAULT 0：读侧不再需要区分"NULL 还是 0"
    expect(covered).toMatchObject({ notnull: 1, dflt_value: "0" });
    expect(updated).toMatchObject({ type: "INTEGER", notnull: 0 });
    db.close();
  });

  it("升级前的老会话升级后仍是「没生成过」，行为与升级前一样", () => {
    const { db, sessions } = setup();
    // 模拟老代码的 INSERT：不带新列，全靠库默认值
    db.prepare("INSERT INTO sessions (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      "legacy",
      "default",
      "升级前的对话",
      1,
      1,
    );
    expect(sessions.get("legacy")).toMatchObject({
      summary: null,
      summaryCoveredSeq: 0,
      summaryUpdatedAt: null,
    });
    db.close();
  });

  it("新建会话从「没生成过」开始", () => {
    const { sessions, sessionId, db } = setup();
    expect(sessions.get(sessionId)).toMatchObject({
      summary: null,
      summaryCoveredSeq: 0,
      summaryUpdatedAt: null,
    });
    db.close();
  });
});

describe("setSummary / clearSummary", () => {
  it("三列一起落地，get 与 list 都读得到", () => {
    const { sessions, sessionId, db } = setup();
    expect(sessions.setSummary(sessionId, { summary: "看目录 D:\\项目，回复「有 3 个包」", coveredSeq: 7 })).toBe(
      true,
    );

    const got = sessions.get(sessionId);
    expect(got?.summary).toBe("看目录 D:\\项目，回复「有 3 个包」");
    expect(got?.summaryCoveredSeq).toBe(7);
    // 写入时间必须有值：界面靠它说"覆盖到 3 分钟前"
    expect(typeof got?.summaryUpdatedAt).toBe("number");

    // 列表走的是 SELECT *，新列同样要带出来（漏了会让面板永远不显示摘要）
    expect(sessions.list("default")[0]).toMatchObject({
      summary: "看目录 D:\\项目，回复「有 3 个包」",
      summaryCoveredSeq: 7,
    });
    db.close();
  });

  it("不动 updated_at：自动总结不该把老会话顶到列表最前面", () => {
    const { sessions, sessionId, db } = setup();
    // 先钉一个明显是过去的时间，避免"同一毫秒"让断言失真
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(1234, sessionId);

    sessions.setSummary(sessionId, { summary: "总结了一句", coveredSeq: 3 });
    sessions.clearSummary(sessionId);

    expect(sessions.get(sessionId)?.updatedAt).toBe(1234);
    db.close();
  });

  it("空摘要等于没摘要：写空串清回 NULL，覆盖点归 0", () => {
    const { sessions, sessionId, db } = setup();
    sessions.setSummary(sessionId, { summary: "先有一句", coveredSeq: 5 });
    expect(sessions.setSummary(sessionId, { summary: "   \n ", coveredSeq: 9 })).toBe(true);

    // 库里留一个空串会让界面画出一行空白小字；NULL 才是"没生成过"
    expect(sessions.get(sessionId)).toMatchObject({
      summary: null,
      summaryCoveredSeq: 0,
      summaryUpdatedAt: null,
    });
    db.close();
  });

  it("clearSummary 连覆盖点一起归零：留着旧的会让下一轮跳过中间那段", () => {
    const { sessions, sessionId, db } = setup();
    sessions.setSummary(sessionId, { summary: "第一句；第二句", coveredSeq: 11 });
    expect(sessions.clearSummary(sessionId)).toBe(true);
    expect(sessions.get(sessionId)).toMatchObject({
      summary: null,
      summaryCoveredSeq: 0,
      summaryUpdatedAt: null,
    });
    db.close();
  });

  it("会话不存在时返回 false，不抛——自动总结撞上刚被删的会话不该炸掉那一轮", () => {
    const { sessions, db } = setup();
    expect(sessions.setSummary("no-such-session", { summary: "写不进去", coveredSeq: 1 })).toBe(false);
    expect(sessions.clearSummary("no-such-session")).toBe(false);
    db.close();
  });

  it("坏摘要只是坏文本，写进去读出来不崩", () => {
    const { sessions, sessionId, db } = setup();
    // 制表符、换行、NUL、引号：摘要是一段自由文本，store 不该把它当结构化数据解析
    const nasty = "总结\u0000\t换行\n「引号」\\ 反斜杠";
    expect(sessions.setSummary(sessionId, { summary: nasty, coveredSeq: 2 })).toBe(true);
    expect(sessions.get(sessionId)?.summary).toBe(nasty);
    db.close();
  });

});
