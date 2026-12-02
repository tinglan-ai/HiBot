import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DAY_MS, planArtifactPrune } from "../src/artifact-prune.js";
import { createSessionsRepo, createTaskRunsRepo, defaultMigrationsDir, migrate, openDb } from "../src/index.js";

const migrations = defaultMigrationsDir();
const columns = ["expires_at", "retained", "deleted_at"];
const now = 30 * DAY_MS;

describe("产物保留迁移与查询", () => {
  it("新库支持过期查询、保留和幂等标记，任务详情仍读取已过期记录", () => {
    const db = openDb(":memory:");
    try {
      migrate(db, migrations);
      expect(db.prepare("PRAGMA table_info(task_artifacts)").all().map((row) => row.name))
        .toEqual(expect.arrayContaining(columns));
      const tasks = createTaskRunsRepo(db);
      const sessionId = createSessionsRepo(db).create({ agentId: "default" }).id;
      const insert = (jobId: string) => tasks.insert({ sessionId, agentId: null, jobId, command: "test" });
      const interrupted = insert("interrupted");
      tasks.interruptRunning();
      const running = insert("running");
      const done = insert("done");
      tasks.finishByJobId(done.jobId, "done", { exitCode: 0, outputBytes: 0 });
      const add = (taskId: string, path: string, createdAt = 0) =>
        tasks.addArtifact({ taskId, path, bytes: 1, createdAt, messageId: null });
      add(interrupted.id, "/interrupted");
      add(running.id, "/running");
      add(done.id, "/expired");
      add(done.id, "/retained");
      add(done.id, "/fresh", 1);
      const retained = tasks.listSteps(done.id).artifacts.find((row) => row.path === "/retained")!;
      expect(tasks.retainArtifact(running.id, retained.id)).toBe(false);
      expect(tasks.retainArtifact(done.id, retained.id)).toBe(true);
      expect(tasks.listExpiredArtifacts(now - 1)).toEqual([]);
      const [expired] = tasks.listExpiredArtifacts(now);
      expect(tasks.listExpiredArtifacts(now).map((row) => row.path)).toEqual(["/expired"]);
      expect(expired).toMatchObject({ expiresAt: now, retained: false, deletedAt: null });
      for (const taskId of [running.id, interrupted.id]) {
        expect(tasks.markArtifactDeleted(tasks.listSteps(taskId).artifacts[0]!.id, now)).toBe(false);
      }
      expect(tasks.markArtifactDeleted(retained.id, now)).toBe(false);
      expect(tasks.markArtifactDeleted(expired!.id, now)).toBe(true);
      expect(tasks.markArtifactDeleted(expired!.id, now)).toBe(false);
      expect(tasks.retainArtifact(done.id, expired!.id)).toBe(false);
      expect(tasks.listExpiredArtifacts(now)).toEqual([]);
      expect(tasks.listSteps(done.id).artifacts).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: expired!.id, deletedAt: now }),
        expect.objectContaining({ id: retained.id, retained: true }),
      ]));
    } finally {
      db.close();
    }
  });

  it("将 0033 老库的产物按创建时间回填 30 天到期日", () => {
    const older = mkdtempSync(join(tmpdir(), "hibot-artifact-migration-"));
    const db = openDb(":memory:");
    try {
      for (const file of readdirSync(migrations).filter((entry) => Number(entry.slice(0, 4)) <= 33)) {
        copyFileSync(join(migrations, file), join(older, file));
      }
      expect(migrate(db, older).to).toBe(33);
      const session = createSessionsRepo(db).create({ agentId: "default" });
      const tasks = createTaskRunsRepo(db);
      const task = tasks.insert({ sessionId: session.id, agentId: null, jobId: "legacy", command: "test" });
      db.prepare("INSERT INTO task_artifacts (id, task_id, path, bytes, created_at) VALUES ('legacy', ?, '/ws/a', 1, 10)")
        .run(task.id);

      expect(migrate(db, migrations)).toEqual({ from: 33, to: 34, applied: ["0034_task_artifact_retention.sql"] });
      expect(db.prepare("PRAGMA table_info(task_artifacts)").all().map((row) => row.name))
        .toEqual(expect.arrayContaining(columns));
      expect(tasks.listSteps(task.id).artifacts).toEqual([{
        id: "legacy", taskId: task.id, path: "/ws/a", bytes: 1, createdAt: 10, messageId: null,
        expiresAt: 10 + now, retained: false, deletedAt: null,
      }]);
    } finally {
      db.close();
      rmSync(older, { recursive: true, force: true });
    }
  });
});

describe("产物清理计划", () => {
  const managedRoot = resolve("artifacts");
  const row = {
    id: "a", taskId: "t", path: resolve(managedRoot, "report.md"), createdAt: 0,
    expiresAt: now, retained: false, deletedAt: null,
  };
  const plan = (overrides: Partial<Parameters<typeof planArtifactPrune>[0][number]> = {},
    options: Partial<Parameters<typeof planArtifactPrune>[1]> = {}) =>
    planArtifactPrune([{ ...row, ...overrides }], { now, taskStatus: () => "done", ...options });

  it("标记到期的记录，默认没有磁盘文件候选", () => {
    expect(plan()).toEqual({ markIds: [row.id], deletePaths: [] });
    expect(plan({ expiresAt: null }, { now: DAY_MS, retentionDays: 1 }).markIds).toEqual([row.id]);
  });

  it("跳过未到期记录并优先采用已登记到期日", () => {
    expect(plan({ expiresAt: now + 1 }, { retentionDays: 1 }).markIds).toEqual([]);
    expect(plan({ expiresAt: null }, { now: DAY_MS - 1, retentionDays: 1 }).markIds).toEqual([]);
  });

  it("跳过已保留的产物", () => {
    expect(plan({ retained: true }).markIds).toEqual([]);
  });

  it("跳过运行中、中断或无法查到所属任务的产物", () => {
    for (const status of ["running", "interrupted", undefined] satisfies ReturnType<Parameters<typeof planArtifactPrune>[1]["taskStatus"]>[]) {
      expect(plan({}, { taskStatus: () => status }).markIds).toEqual([]);
    }
  });

  it("跳过已标记的产物", () => {
    expect(plan({ deletedAt: 0 }).markIds).toEqual([]);
  });

  it("磁盘候选严格限制在托管根目录之内", () => {
    expect(plan({}, { managedRoot }).deletePaths).toEqual([row.path]);
    for (const path of [managedRoot, "relative.md", `${managedRoot}-outside/report.md`, `${managedRoot}/../ws/report.md`]) {
      expect(plan({ path }, { managedRoot })).toEqual({ markIds: [row.id], deletePaths: [] });
    }
  });
});
