import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/**
 * 打开数据库。只在宿主进程里调用——渲染器永不直连（ADR-0004）。
 *
 * 关键 pragma：
 * - WAL：读写不互相阻塞
 * - synchronous=NORMAL：WAL 下的推荐值，崩溃最多丢最后一个事务
 * - foreign_keys=ON：级联删除生效
 */
export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** 当前 schema 版本（0 = 空库） */
export function schemaVersion(db: Db): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return row?.user_version ?? 0;
}

/**
 * 行类型断言只在这里发生一次。
 *
 * 为什么允许 `as`：node:sqlite 返回 `Record<string, SQLOutputValue>`，
 * 而我们用 Zod 级别的约定（迁移 SQL）保证列形状。把断言收敛到两个函数里，
 * 好处是业务代码不再散落 `as`，要查"谁在骗类型系统"只看这个文件。
 */
export function allRows<T>(db: Db, sql: string, ...params: Array<string | number | null>): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function getRow<T>(db: Db, sql: string, ...params: Array<string | number | null>): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

export function runStatement(db: Db, sql: string, ...params: Array<string | number | null>): void {
  db.prepare(sql).run(...params);
}
