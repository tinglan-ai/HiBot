import { allRows, getRow, type Db } from "./db.js";

/**
 * 文件快照（B0 文件历史与「撤销这一轮」）。
 *
 * 一行 = 「这一轮第一次碰到某个文件时，它是什么样」，撤销按 run 回放。
 *
 * **这里不存文件内容**：备份放磁盘（`.backup/<run_id>/<相对路径>`），表里只有路径与种类。
 * 500MB 的备份上限如果放进库里，数据库会变成一个二进制仓库，用户也没法自己进目录翻。
 *
 * `kind` 四态是 TabTin 的 file-history-core 踩过坑的结论，不是分类癖：
 * 只分「有备份 / 没备份」会让软链和目录被当成 `absent` 去删，而那是不可逆的破坏。
 *
 * 只有"记 / 读 / 问有没有"四个动作。**不做清理**：500MB 上限的清理还没有调用方，
 * 等真做的时候才知道它该按什么挑（按大小还是按时间），现在写一个没人调的方法只是负债。
 */

/** 备份种类。字面量与迁移 0027 的注释、宿主的判定一一对应，改名要同步三处 */
export type FileSnapshotKind = "file" | "absent" | "unsupported" | "backup-failed";

export interface FileSnapshotRow {
  runId: string;
  /** 绝对路径（入库前已 resolve 且校验在工作区内） */
  absPath: string;
  /** 备份文件绝对路径；只有 kind = "file" 有 */
  backupPath: string | null;
  kind: FileSnapshotKind;
  /**
   * 备份失败 / 不支持的原因（「磁盘满」「目录」）。
   *
   * 为什么要落库而不是只记在心里：撤销发生在另一个请求里，那一刻只剩这一行记录，
   * 没有原因就只能对用户说"没恢复"，而他说不出是哪一步坏的。
   */
  reason: string | null;
  /** epoch ms */
  createdAt: number;
}

interface RawSnapshot {
  run_id: string;
  abs_path: string;
  backup_path: string | null;
  kind: FileSnapshotKind;
  reason: string | null;
  created_at: number;
}

const toRow = (raw: RawSnapshot): FileSnapshotRow => ({
  runId: raw.run_id,
  absPath: raw.abs_path,
  backupPath: raw.backup_path,
  kind: raw.kind,
  reason: raw.reason,
  createdAt: raw.created_at,
});

export interface FileSnapshotInput {
  runId: string;
  absPath: string;
  kind: FileSnapshotKind;
  /** 省略 = null：只有 kind = "file" 才该有备份路径 */
  backupPath?: string | null;
  /** 省略 = null：备份成了就不必解释 */
  reason?: string | null;
  createdAt: number;
}

export function createFileSnapshotsRepo(db: Db) {
  return {
    /**
     * 记一条，**同一 run 同一 abs_path 只留第一条**。
     *
     * OR IGNORE 而不是先查再插：并发的两次写会同时通过"查"，于是插进两条，
     * 而第二条备份的是"已经改过一次的内容"——撤销就会回到第二步而不是这一轮开始前。
     * 返回最终存着的那一行（重复时是第一条），调用方据此拿到真正的 kind 与备份路径。
     */
    record(input: FileSnapshotInput): FileSnapshotRow {
      db.prepare(
        `INSERT OR IGNORE INTO file_snapshots (run_id, abs_path, backup_path, kind, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        input.runId,
        input.absPath,
        input.backupPath ?? null,
        input.kind,
        input.reason ?? null,
        input.createdAt,
      );
      const stored = this.get(input.runId, input.absPath);
      // 刚插进去又读不回来，只可能是库坏了：抛比返回 null 好，至少日志里看得见
      if (stored === null) throw new Error(`文件快照写入后读不回来：${input.runId} ${input.absPath}`);
      return stored;
    },

    /** 这一轮有没有记过这个文件。引擎在复制备份之前先问一次，否则会覆盖掉"第一次"的那份 */
    get(runId: string, absPath: string): FileSnapshotRow | null {
      const raw = getRow<RawSnapshot>(
        db,
        "SELECT * FROM file_snapshots WHERE run_id = ? AND abs_path = ?",
        runId,
        absPath,
      );
      return raw ? toRow(raw) : null;
    },

    /** 一轮的全部记录，按记下来的顺序（撤销就按这个顺序回放） */
    listByRun(runId: string): FileSnapshotRow[] {
      return allRows<RawSnapshot>(
        db,
        "SELECT * FROM file_snapshots WHERE run_id = ? ORDER BY created_at ASC, rowid ASC",
        runId,
      ).map(toRow);
    },

    /** 这一轮有没有记录。界面靠它决定「这一轮能不能撤销」——没有记录就别给按钮 */
    hasRun(runId: string): boolean {
      return getRow<{ one: number }>(db, "SELECT 1 AS one FROM file_snapshots WHERE run_id = ? LIMIT 1", runId) !== undefined;
    },
  };
}

/** 仓储的类型别名：宿主按结构注入用，不必 import 整个 store 的工厂 */
export type FileSnapshotsRepo = ReturnType<typeof createFileSnapshotsRepo>;
