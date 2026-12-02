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
});
