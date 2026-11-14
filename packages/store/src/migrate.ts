import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.js";

/**
 * 迁移：编号 SQL 文件 + user_version 记账。
 *
 * 规则（见 docs-internal/10-架构/02-数据模型与存储）：
 * 1. 每个文件在一个事务里执行，失败整体回滚并抛错（阻止启动，不要带着半套 schema 跑）
 * 2. 只加不删——这是"能回滚到上一版安装包"的前提
 * 3. 文件名必须形如 0001_init.sql，按数字升序执行
 */
export interface MigrationResult {
  from: number;
  to: number;
  applied: string[];
}

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function migrate(db: Db, migrationsDir: string): MigrationResult {
  const files = readdirSync(migrationsDir)
    .filter((f) => FILE_RE.test(f))
    .toSorted();

  const currentRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const from = currentRow?.user_version ?? 0;
  const applied: string[] = [];

  for (const file of files) {
    const match = FILE_RE.exec(file);
    if (!match) continue;
    const version = Number(match[1]);
    if (version <= from) continue;

    const sql = readFileSync(join(migrationsDir, file), "utf8");
    db.exec("BEGIN");
    try {
      // node:sqlite 的 exec 支持多语句
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec("COMMIT");
      applied.push(file);
    } catch (error) {
      db.exec("ROLLBACK");
      // 每个文件各一个事务：这条失败回滚的只是本文件，前面的已经提交。
      // 报真实版本而不是 from——运维照这句话找回滚点，说错了就是误导。
      const actual = (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? from;
      throw new Error(
        `迁移失败：${file}（已应用 ${applied.length} 个）。数据库当前版本 ${actual}。原因：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  const to = (db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0;
  return { from, to, applied };
}
