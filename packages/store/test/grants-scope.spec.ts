import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGrantsRepo } from "../src/approvals.js";
import { defaultMigrationsDir, migrate } from "../src/index.js";
import { openDb } from "../src/db.js";

describe("授权作用域", () => {
  it("长期授权跨 run 生效，本任务授权只在同一 run 生效", () => {
    const db = openDb(":memory:");
    migrate(db, defaultMigrationsDir());
    const grants = createGrantsRepo(db);
    grants.add({ fingerprint: "fp-run", toolName: "run_command", grantScope: "command_text", ttlMs: 60_000, scopeKind: "run", scopeId: "run-a" });
    grants.add({ fingerprint: "fp-long", toolName: "run_command", grantScope: "command_text", ttlMs: 60_000 });
    expect(grants.activeFingerprints("run-a").toSorted()).toEqual(["fp-long", "fp-run"]);
    expect(grants.activeFingerprints("run-b")).toEqual(["fp-long"]);
    expect(grants.list().map((row) => row.fingerprint)).toEqual(["fp-long"]);
    expect(grants.removeRun("run-a")).toBe(1);
    expect(grants.activeFingerprints("run-a")).toEqual(["fp-long"]);
    db.close();
  });

  it("从 v32 升级到 v33 后保留旧授权并支持同指纹的本任务授权", () => {
    const migrations = defaultMigrationsDir();
    const dir = mkdtempSync(join(tmpdir(), "hibot-grants-migration-"));
    try {
      const files = readdirSync(migrations).filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file));
      for (const file of files.filter((entry) => Number(entry.slice(0, 4)) <= 32)) {
        copyFileSync(join(migrations, file), join(dir, file));
      }

      const db = openDb(":memory:");
      try {
        expect(migrate(db, dir).to).toBe(32);
        db.exec(`INSERT INTO grants (fingerprint, tool_name, grant_scope, created_at, expires_at) VALUES
          ('fp-legacy', 'run_command', 'command_text', 100, 1_000),
          ('fp-expired', 'write_file', 'path', 100, 200)`);

        const migration = "0033_grant_scope.sql";
        copyFileSync(join(migrations, migration), join(dir, migration));
        expect(migrate(db, dir)).toEqual({ from: 32, to: 33, applied: [migration] });
        expect(db.prepare("SELECT name FROM pragma_index_list('grants') WHERE name = 'idx_grants_expiry'").get())
          .toEqual({ name: "idx_grants_expiry" });

        const grants = createGrantsRepo(db);
        expect(grants.list(100)).toHaveLength(2);
        expect(grants.list(100)).toEqual(expect.arrayContaining([
          { fingerprint: "fp-legacy", toolName: "run_command", grantScope: "command_text", scopeKind: "fingerprint", scopeId: "", createdAt: 100, expiresAt: 1_000 },
          { fingerprint: "fp-expired", toolName: "write_file", grantScope: "path", scopeKind: "fingerprint", scopeId: "", createdAt: 100, expiresAt: 200 },
        ]));
        expect(grants.activeFingerprints("run-b", 200)).toEqual(["fp-legacy"]);

        grants.add({ fingerprint: "fp-legacy", toolName: "run_command", grantScope: "command_text", ttlMs: 60_000, scopeKind: "run", scopeId: "run-a" });
        expect(grants.removeRun("run-a")).toBe(1);
        expect(grants.activeFingerprints("run-a", 200)).toEqual(["fp-legacy"]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
