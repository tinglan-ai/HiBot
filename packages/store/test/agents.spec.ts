import { describe, expect, it } from "vitest";
import { createAgentsRepo } from "../src/agents.js";
import { openDb } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { defaultMigrationsDir } from "../src/index.js";

function freshDb() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  return db;
}

describe("Bot 仓储", () => {
  it("迁移后就有默认 Bot", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const all = agents.list();
    expect(all).toHaveLength(1);
    expect(all[0]?.id).toBe("default");
    db.close();
  });

  it("创建、读取、局部更新", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const created = agents.create({ name: "小周", emoji: "🧑‍💻", persona: "爱较真" });

    expect(agents.get(created.id)?.name).toBe("小周");
    const updated = agents.update(created.id, { name: "老周" });
    expect(updated?.name).toBe("老周");
    expect(updated?.emoji).toBe("🧑‍💻");
    expect(updated?.persona).toBe("爱较真");
    // model 显式置空要生效，不能被"没传"混过去
    expect(agents.update(created.id, { model: null })?.model).toBeNull();
    db.close();
  });

  it("重名被唯一索引拒绝；软删后名字可以复用", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const first = agents.create({ name: "小周" });
    expect(() => agents.create({ name: "小周" })).toThrow(/UNIQUE/);

    agents.archive(first.id);
    expect(() => agents.create({ name: "小周" })).not.toThrow();
    db.close();
  });

  it("默认 Bot 被软删后能恢复，而不是撞主键", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    agents.archive("default");
    expect(agents.get("default")).toBeNull();

    const restored = agents.ensureDefault();
    expect(restored.id).toBe("default");
    expect(agents.list()).toHaveLength(1);
    db.close();
  });
});
