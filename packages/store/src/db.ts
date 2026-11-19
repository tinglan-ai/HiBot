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

/**
 * 这次构建里的 SQLite 是否带 FTS5。
 *
 * 会话搜索用它决定走全文索引还是退回 LIKE（见 ./search.ts）。搜标点的查询、
 * 以及没编进 FTS5 的构建，都是同一条降级路。
 *
 * 探 pragma_module_list 而不是试着建一张虚表：建虚表会动 schema，
 * 而这里只想"问一句"。查不到（老 SQLite 没有这个表值函数）也按不可用处理——
 * 退到 LIKE 只是慢，抛出去会让搜索整块不可用。
 */
export function fts5Available(db: Db): boolean {
  try {
    const row = db
      .prepare("SELECT count(*) AS n FROM pragma_module_list WHERE name = 'fts5'")
      .get() as { n?: number } | undefined;
    return (row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}
