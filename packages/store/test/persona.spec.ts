import { describe, expect, it } from "vitest";
import { createAgentsRepo } from "../src/agents.js";
import { openDb } from "../src/db.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";
import { createPersonaRepo } from "../src/persona.js";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  return db;
}

describe("人格版本仓储", () => {
  it("append 返回刚写入的那一版", () => {
    const db = freshDb();
    const persona = createPersonaRepo(db);

    const row = persona.append("default", "爱较真", 1234);
    expect(row).toMatchObject({ agentId: "default", persona: "爱较真", createdAt: 1234 });
    expect(persona.get("default", row.id)).toEqual(row);
    db.close();
  });

  it("list 新的在前；同一毫秒保存的两版按插入先后", () => {
    const db = freshDb();
    const persona = createPersonaRepo(db);

    persona.append("default", "第一版", 1000);
    persona.append("default", "第二版", 2000);
    // 同一毫秒：created_at 分不出先后，只能靠自增 id
    persona.append("default", "第三版", 2000);

    expect(persona.list("default").map((v) => v.persona)).toEqual(["第三版", "第二版", "第一版"]);
    db.close();
  });

  it("list 遵循 limit", () => {
    const db = freshDb();
    const persona = createPersonaRepo(db);

    for (let i = 1; i <= 5; i += 1) persona.append("default", `第${i}版`, i * 1000);

    expect(persona.list("default", 2).map((v) => v.persona)).toEqual(["第5版", "第4版"]);
    expect(persona.list("default")).toHaveLength(5);
    db.close();
  });

  it("append 后只留最近 20 版，且不碰别的 Bot", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const persona = createPersonaRepo(db);
    const other = agents.create({ name: "另一个" });

    persona.append(other.id, "别人的老版", 1);
    for (let i = 1; i <= 25; i += 1) persona.append("default", `第${i}版`, i * 1000);

    // limit 给到 100：返回 20 条就说明表里真的被修剪了，不是被默认 limit 截掉
    const kept = persona.list("default", 100);
    expect(kept).toHaveLength(20);
    expect(kept.map((v) => v.persona)).toEqual(
      Array.from({ length: 20 }, (_, i) => `第${25 - i}版`),
    );
    // 修剪的 WHERE 必须带 agent_id，否则删别人的人格
    expect(persona.list(other.id).map((v) => v.persona)).toEqual(["别人的老版"]);
    db.close();
  });

  it("get 校验归属：拿别的 Bot 的版本号返回 null", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const persona = createPersonaRepo(db);
    const other = agents.create({ name: "另一个" });

    const theirs = persona.append(other.id, "别人的", 1000);
    expect(persona.get("default", theirs.id)).toBeNull();
    expect(persona.get(other.id, theirs.id)?.persona).toBe("别人的");
    expect(persona.get("default", 999999)).toBeNull();
    db.close();
  });

  it("Bot 被硬删时人格历史级联清空", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const persona = createPersonaRepo(db);
    const created = agents.create({ name: "小周" });

    persona.append(created.id, "第一版", 1000);
    persona.append(created.id, "第二版", 2000);
    expect(persona.list(created.id)).toHaveLength(2);

    db.prepare("DELETE FROM agents WHERE id = ?").run(created.id);
    // 表里残留孤儿行的话这里会读到两条
    expect(persona.list(created.id)).toEqual([]);
    db.close();
  });
});
