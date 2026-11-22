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

  it("归档列表只含已归档的，按归档时间倒序", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const first = agents.create({ name: "小周" });
    const second = agents.create({ name: "小满" });
    // default 还在用，不该出现在回收站里
    expect(agents.listArchived()).toEqual([]);

    agents.archive(first.id);
    agents.archive(second.id);
    // 直接写死 deleted_at：靠 Date.now() 排队会在同一毫秒撞上，测的就不是"按时间倒序"了
    db.prepare("UPDATE agents SET deleted_at = ? WHERE id = ?").run(2000, first.id);
    db.prepare("UPDATE agents SET deleted_at = ? WHERE id = ?").run(1000, second.id);

    const archived = agents.listArchived();
    expect(archived.map((a) => a.id)).toEqual([first.id, second.id]);
    expect(archived.map((a) => a.archivedAt)).toEqual([2000, 1000]);
    expect(archived.some((a) => a.id === "default")).toBe(false);
    db.close();
  });

  it("恢复归档的 Bot 后重新出现在 list()，且回收站里没有了", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const created = agents.create({ name: "小周" });
    agents.archive(created.id);
    expect(agents.get(created.id)).toBeNull();
    expect(agents.list().map((a) => a.id)).not.toContain(created.id);

    const restored = agents.restore(created.id);
    expect(restored?.id).toBe(created.id);
    expect(restored?.name).toBe("小周");
    expect(restored?.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
    expect(agents.get(created.id)?.id).toBe(created.id);
    expect(agents.list().map((a) => a.id)).toContain(created.id);
    expect(agents.listArchived()).toEqual([]);
    expect(agents.restore(created.id)).toBeNull();
    db.close();
  });

  it("restore 对不存在的 id 和在用的 Bot 都返回 null", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    expect(agents.restore("不存在的-id")).toBeNull();
    expect(agents.restore("default")).toBeNull();
    db.close();
  });

  it("恢复时名字被在用的 Bot 占着，让 UNIQUE 约束抛出来，且不留下半边状态", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const old = agents.create({ name: "小周" });
    agents.archive(old.id);
    const replacement = agents.create({ name: "小周" });

    expect(() => agents.restore(old.id)).toThrow(/UNIQUE/);
    // 失败的恢复不能顺手清掉 deleted_at：原来那条还得老老实实待在回收站里
    expect(agents.get(old.id)).toBeNull();
    expect(agents.listArchived().map((a) => a.id)).toEqual([old.id]);
    expect(agents.get(replacement.id)?.name).toBe("小周");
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

  it("Bot 可以指定自己的网关；不指定时是 null（跟着默认网关）", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    // 迁移只加列不回填：存量 Bot 留着 NULL，升级后行为不变
    expect(agents.get("default")?.providerId).toBeNull();

    const created = agents.create({ name: "小周", providerId: "gw-work" });
    expect(created.providerId).toBe("gw-work");
    expect(agents.get(created.id)?.providerId).toBe("gw-work");
    expect(agents.list().find((a) => a.id === created.id)?.providerId).toBe("gw-work");
    db.close();
  });

  it("改网关：只改传了的字段，显式置 null 能退回默认网关", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const created = agents.create({ name: "小周", providerId: "gw-work" });

    // 改名字不该顺手把网关清掉
    expect(agents.update(created.id, { name: "老周" })?.providerId).toBe("gw-work");
    expect(agents.update(created.id, { providerId: "gw-home" })?.providerId).toBe("gw-home");
    // null = 用默认网关，和"没传"是两件事
    expect(agents.update(created.id, { providerId: null })?.providerId).toBeNull();
    expect(agents.get(created.id)?.providerId).toBeNull();
    db.close();
  });

  it("归档列表也带 providerId，恢复后还是原来那个网关", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    const created = agents.create({ name: "小周", providerId: "gw-work" });
    agents.archive(created.id);

    expect(agents.listArchived().find((a) => a.id === created.id)?.providerId).toBe("gw-work");
    expect(agents.restore(created.id)?.providerId).toBe("gw-work");
    db.close();
  });

  it("默认 Bot 用矢量预设，创建/更新能往返，显式置空能退回 emoji", () => {
    const db = freshDb();
    const agents = createAgentsRepo(db);
    // 0023 只把默认 Bot 的默认 emoji 换成预设；用户自己的 Bot 不会被动
    expect(agents.get("default")?.avatar).toBe("preset:geom-circle");

    const created = agents.create({ name: "小周", avatar: "preset:animal-cat" });
    expect(created.avatar).toBe("preset:animal-cat");
    expect(agents.get(created.id)?.avatar).toBe("preset:animal-cat");

    const uploadId = "a".repeat(64);
    expect(agents.update(created.id, { avatar: `upload:${uploadId}` })?.avatar).toBe(
      `upload:${uploadId}`,
    );
    // 改名不该顺手把头像清掉
    expect(agents.update(created.id, { name: "老周" })?.avatar).toBe(`upload:${uploadId}`);
    // null = 换回 emoji，和"没传"是两件事
    expect(agents.update(created.id, { avatar: null })?.avatar).toBeNull();
    db.close();
  });
});
