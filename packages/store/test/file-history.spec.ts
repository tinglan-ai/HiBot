import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { createFileSnapshotsRepo } from "../src/file-history.js";
import { defaultMigrationsDir } from "../src/index.js";
import { migrate } from "../src/migrate.js";

/**
 * 文件快照仓储（B0）。
 *
 * 这里钉的是两条不变量，别的都只是存取：
 * - **同一 run 同一文件只留第一条**（留第二条的话撤销回不到这一轮开始前）；
 * - **backup-failed 也要落库**（不落库 = 这个文件在撤销时被静默跳过）。
 */

function setup() {
  const db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
  return { db, repo: createFileSnapshotsRepo(db) };
}

describe("文件快照仓储", () => {
  it("记一条再读回来：字段完整，只有 file 带备份路径", () => {
    const { db, repo } = setup();
    repo.record({
      runId: "run-1",
      absPath: "/ws/a.txt",
      kind: "file",
      backupPath: "/ws/.backup/run-1/a.txt",
      createdAt: 111,
    });
    const row = repo.get("run-1", "/ws/a.txt");
    expect(row).toEqual({
      runId: "run-1",
      absPath: "/ws/a.txt",
      backupPath: "/ws/.backup/run-1/a.txt",
      kind: "file",
      reason: null,
      createdAt: 111,
    });

    // 没备份的两种：路径是 null，原因要能读出来（撤销那句话靠它）
    const failed = repo.record({
      runId: "run-1",
      absPath: "/ws/b.bin",
      kind: "backup-failed",
      reason: "磁盘满",
      createdAt: 112,
    });
    expect(failed.backupPath).toBeNull();
    expect(failed.reason).toBe("磁盘满");
    db.close();
  });

  it("同一 run 同一文件记两次只留第一条：撤销才能回到这一轮开始前", () => {
    const { db, repo } = setup();
    const first = repo.record({
      runId: "run-2",
      absPath: "/ws/a.txt",
      kind: "file",
      backupPath: "/ws/.backup/run-2/a.txt",
      createdAt: 100,
    });
    // 第二次改完再来记：库里有第一条，就不能被这条覆盖
    const second = repo.record({
      runId: "run-2",
      absPath: "/ws/a.txt",
      kind: "file",
      backupPath: "/ws/.backup/run-2/a.txt.v2",
      createdAt: 200,
    });
    expect(second.backupPath).toBe(first.backupPath);
    expect(repo.listByRun("run-2")).toHaveLength(1);
    // 不同的 run 是另一条记录：按轮回放，不能互相顶掉
    repo.record({ runId: "run-3", absPath: "/ws/a.txt", kind: "absent", createdAt: 300 });
    expect(repo.listByRun("run-3")).toHaveLength(1);
    db.close();
  });

  it("listByRun 只给这一轮，按记下来的顺序", () => {
    const { db, repo } = setup();
    for (const [index, path] of ["/ws/b.txt", "/ws/a.txt", "/ws/c.txt"].entries()) {
      repo.record({ runId: "run-4", absPath: path, kind: "file", backupPath: `/b/${index}`, createdAt: 100 + index });
    }
    repo.record({ runId: "run-5", absPath: "/ws/z.txt", kind: "absent", createdAt: 999 });
    expect(repo.listByRun("run-4").map((row) => row.absPath)).toEqual(["/ws/b.txt", "/ws/a.txt", "/ws/c.txt"]);
    expect(repo.listByRun("nobody")).toEqual([]);
    db.close();
  });

  it("hasRun 决定界面给不给「撤销」：没有记录就没有", () => {
    const { db, repo } = setup();
    expect(repo.hasRun("run-6")).toBe(false);
    repo.record({ runId: "run-6", absPath: "/ws/a.txt", kind: "absent", createdAt: 1 });
    expect(repo.hasRun("run-6")).toBe(true);
    db.close();
  });
});
