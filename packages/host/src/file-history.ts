import { copyFileSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { RunFile, RunPreview } from "@hibot/protocol";
import { newId, type FileSnapshotKind, type FileSnapshotRow, type FileSnapshotsRepo } from "@hibot/store";
import { BACKUP_DIR_NAME, isInside } from "@hibot/tools";

/**
 * 文件历史与「撤销这一轮」的引擎（B0）。
 *
 * 一轮 = 一个 run_id。这一轮里第一次碰某个文件时记一条快照，撤销就按 run 回放——
 * 回到「这一轮开始之前」，而不是回到倒数第二步。
 *
 * 三条不变量（照 TabTin 的 file-history-core 抄的，它是踩过坑写下来的）：
 * 1. **同一轮同一文件只备份第一次**：第二次改完再备份，备份的已经是改后内容，
 *    撤销把人送回第二步，而用户以为回到了开工前。
 * 2. **备份种类四态**：软链与目录走 `unsupported` 并计入失败，绝不当成 `absent` 去删。
 *    删目录不可逆；删软链删的是链，用户以为删的是文件。
 * 3. **备份失败也要落记录**（`backup-failed`）并计入 failedFiles：不落记录的话这个文件
 *    根本不进撤销的遍历范围，用户看不到它回不去——静默漏记比报错更糟。
 *
 * 存的只是路径与种类，内容在 `.backup/<run_id>/<相对路径>`（见 store 的 0027 迁移）。
 */

/**
 * 快照目录直接用写工具那一个（BACKUP_DIR_NAME）：用户在同一个 `.backup` 里找得到全部备份。
 * 这个名字只有一份，改的时候不会出现"新备份在 A、旧备份在 B"。
 */

/** run_id 会拼进路径：只认安全字符，杜绝 `../` 穿越（与记忆的 agentId 同一条规矩） */
const SAFE_RUN_ID = /^[A-Za-z0-9_-]+$/;

/** 路径当前是什么：四种状态，外加「不存在」（null，算一种正常状态，不是错误） */
export type PathState = "file" | "symlink" | "dir" | "other";

/**
 * 引擎碰磁盘的四个动作。
 *
 * 注入而不是直接调 node:fs：软链、目录、复制失败这三条正是"撤销不可逆"最容易出错的
 * 地方，而 Windows 上造软链要管理员权限、磁盘满也没法稳定复现——靠手测覆盖不到，
 * 只能注入着测。默认实现就是真磁盘。
 */
export interface FileHistoryFs {
  /** 当前是什么；不存在返回 null。读不了（权限等）直接抛，由调用方记成 backup-failed */
  state(abs: string): PathState | null;
  mkdirs(dir: string): void;
  /** 逐字节复制。**不是读写文本**：文本层会把 CRLF 与 BOM 改写掉，撤销就还原不到原样 */
  copy(from: string, to: string): void;
  /** 删一个文件；目标是目录时抛错（绝不递归，删目录不可逆） */
  remove(abs: string): void;
}

const REAL_FS: FileHistoryFs = {
  state(abs) {
    try {
      const info = lstatSync(abs);
      // 顺序有意义：lstat 不跟随链接，isSymbolicLink 要先判，否则软链到目录会被当成 dir
      if (info.isSymbolicLink()) return "symlink";
      if (info.isDirectory()) return "dir";
      if (info.isFile()) return "file";
      return "other";
    } catch (error) {
      // 不存在是常态（本轮新建的文件），不是错误；别的错误交给调用方记成 backup-failed
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  mkdirs: (dir) => mkdirSync(dir, { recursive: true }),
  copy: (from, to) => copyFileSync(from, to),
  remove: (abs) => rmSync(abs, { force: true }),
};

/** trackEdit 的结果：这一轮这个文件被记成了哪一种，以及要贴进工具结果的那句话 */
export interface TrackResult {
  kind: FileSnapshotKind;
  /** 给人看的一句话；空串 = 没什么要说的（本轮新建的文件，工具结果里"已创建"已经说了） */
  note: string;
}

/** 撤销的结果。fail-visible：没能恢复的一个都不许漏，否则用户以为全好了 */
export interface RevertOutcome {
  /** 复制回去的文件（绝对路径） */
  restored: string[];
  /** 本轮新建、已被删掉的文件（绝对路径） */
  removed: string[];
  /** 撤销没碰成的：软链、目录、当初就没备份成的，各自带原因 */
  failedFiles: Array<{ path: string; reason: string }>;
  /**
   * 撤销前那一刻的现场被记进了这个新 run（撤销本身可撤销）。
   *
   * 界面拿它再撤一次就是"撤销这次撤销"。它**总是**有值：哪怕一个文件都没恢复成功，
   * 用户仍可能想回到撤销前的样子（比如撤错了另一轮）。
   */
  undoRunId: string;
}

export interface FileHistoryDeps {
  repo: FileSnapshotsRepo;
  /** 注入只为了单测；不传就是真磁盘 */
  fs?: FileHistoryFs;
  /** 快照时间的来源。注入而不是 Date.now()：清理与回放顺序都靠它 */
  now?: () => number;
}

/** 这一轮的备份目录。按 run 分目录而不是按文件时间戳平铺：撤销要按轮回放 */
function runDirOf(workspaceRoot: string, runId: string): string {
  return join(workspaceRoot, BACKUP_DIR_NAME, runId);
}

function assertRunId(runId: string): void {
  if (!SAFE_RUN_ID.test(runId)) {
    throw new Error(`文件历史：runId 不合法（${runId}）。只允许字母、数字、下划线和短横线`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 这一类"撤不回来"的原因。
 *
 * 预览与撤销后的结果必须用同一句话：用户在确认框里看到的原因，和点完之后看到的
 * 对不上，就会以为是两件事。
 */
function skipReasonOf(row: FileSnapshotRow): string {
  return row.kind === "unsupported"
    ? `这类内容没有备份（${row.reason ?? "软链或目录"}）`
    : `当时没能备份（${row.reason ?? "未知原因"}）`;
}

/** 一条记录在"撤销会怎么处理它"里的样子。预览与撤销回放共用这一份映射 */
function planOf(row: FileSnapshotRow): RunFile {
  switch (row.kind) {
    case "file":
      return { path: row.absPath, action: "restore", reason: null };
    case "absent":
      return { path: row.absPath, action: "delete", reason: null };
    default:
      return { path: row.absPath, action: "skip", reason: skipReasonOf(row) };
  }
}

/** 那一行该怎么跟用户说。空串 = 不必说（见 TrackResult.note） */
function noteOf(row: FileSnapshotRow): string {
  switch (row.kind) {
    case "file":
      return "原内容已留快照";
    case "absent":
      // 工具结果里已经写着"已创建"，再说一遍"原来没有"只是噪音
      return "";
    case "unsupported":
      return `这类内容（${row.reason ?? "软链或目录"}）没有备份，撤销不会碰它`;
    case "backup-failed":
      return `原内容没能备份（${row.reason ?? "未知原因"}），撤销回不到这个文件`;
  }
}

export function createFileHistory(deps: FileHistoryDeps) {
  const { repo } = deps;
  const fs = deps.fs ?? REAL_FS;
  const now = deps.now ?? (() => Date.now());

  return {
    /**
     * 一轮开始时调一次：只校验 run_id，**不预建目录**。
     *
     * 备份目录在真要备份时才建（trackEdit 里 mkdir -p）。一轮里改了 0 个文件的回合
     * 占绝大多数，给它们各留一个空的 `.backup/<run_id>/` 只会让工作区长出一堆空壳，
     * 而按 run 清理只认"有记录的 run"，这些空目录永远轮不到。
     */
    beginRun(runId: string): void {
      assertRunId(runId);
    },

    /**
     * 改动之前留一份。同一轮同一文件重复调只记第一次，返回的仍是第一次的那条。
     *
     * 工作区外的路径**直接拒绝**：`../` 不能让撤销删到工作区外面去。工具那边只在
     * 路径确实在工作区内时才调这里（越界写入是 full 档 + 用户批准的另一种事，
     * 不归这一轮的工作区快照管）。
     */
    trackEdit(runId: string, absPath: string, workspaceRoot: string): TrackResult {
      assertRunId(runId);
      const abs = resolve(absPath);
      if (!isInside(workspaceRoot, abs)) {
        throw new Error(`文件历史：这个路径在工作区外（${absPath}），不记快照`);
      }
      const known = repo.get(runId, abs);
      if (known !== null) return { kind: known.kind, note: noteOf(known) };

      const record = (
        kind: FileSnapshotKind,
        backupPath: string | null,
        reason: string | null,
      ): TrackResult => {
        const row = repo.record({ runId, absPath: abs, kind, backupPath, reason, createdAt: now() });
        return { kind: row.kind, note: noteOf(row) };
      };

      let state: PathState | null;
      try {
        state = fs.state(abs);
      } catch (error) {
        // 看不了这个路径（权限、坏盘）：不能当成"没有这个文件"，那撤销会去删它
        return record("backup-failed", null, `看不了这个路径：${messageOf(error)}`);
      }
      if (state === null) return record("absent", null, null);
      if (state !== "file") {
        const label = state === "symlink" ? "软链" : state === "dir" ? "目录" : "特殊文件";
        return record("unsupported", null, label);
      }

      // 备份路径 = .backup/<run_id>/<相对路径>：保留目录结构，同一个相对路径一眼认得出来
      const backupPath = join(runDirOf(workspaceRoot, runId), relative(resolve(workspaceRoot), abs));
      try {
        fs.mkdirs(dirname(backupPath));
        fs.copy(abs, backupPath);
      } catch (error) {
        // 备份没成也照样落库：不落库这个文件就不在撤销的遍历范围里，用户看不到它回不去
        return record("backup-failed", null, messageOf(error));
      }
      return record("file", backupPath, null);
    },

    /** 这一轮有没有可撤销的改动。界面靠它决定给不给按钮（别的什么都不做） */
    hasRun(runId: string): boolean {
      return repo.hasRun(runId);
    },

    /**
     * 撤销前的清单：会恢复哪些、会删哪些、哪几个撤不回来（带原因）。
     *
     * 只读表、不碰磁盘：用户在确认框里看到的就是将要发生的事，而这一刻什么都还没发生。
     */
    preview(runId: string): RunPreview {
      return { runId, files: repo.listByRun(runId).map(planOf) };
    },

    /**
     * 撤销一轮：有备份的复制回去，本轮新建的删掉，其余如实计入 failedFiles。
     *
     * 只碰这一轮记过的路径——用户自己手改的、别的来源改的，一条都不许动。
     * 撤销本身也留快照（"撤销可撤销"）不在这里做：那是调用方另开一个 run 的事，
     * 它得先把当前内容记下来，再调这里。这里只管回放。
     */
    revertRun(runId: string, workspaceRoot: string): RevertOutcome {
      const rows = repo.listByRun(runId);
      const outcome: RevertOutcome = { restored: [], removed: [], failedFiles: [], undoRunId: newId() };
      /**
       * 先记"现在"，再回放。
       *
       * 顺序不能反：先回放的话，用户误点一次撤销就再也回不到撤销前了——而"点错了"
       * 在危险操作上是常态，不是意外。撤销前那一刻的现场记进新 run，界面上那颗
       * 「撤销这次撤销」就是拿它回放的。
       *
       * 不吞异常：这一步失败（只可能是我们自己拼错了 runId 这类 bug）时还没有任何文件
       * 被动过，报错比"撤了一半又没有退路"干净。文件系统本身的问题在 trackEdit 里
       * 已经落成 backup-failed，不会抛。
       */
      for (const row of rows) {
        if (!isInside(workspaceRoot, row.absPath)) continue;
        this.trackEdit(outcome.undoRunId, row.absPath, workspaceRoot);
      }
      for (const row of rows) {
        const abs = row.absPath;
        // 记录读回来时再校验一次：表里的数据可能来自更早的版本或别处，撤销不能只信它
        if (!isInside(workspaceRoot, abs)) {
          outcome.failedFiles.push({ path: abs, reason: "记录里的路径在工作区外，撤销不会碰它" });
          continue;
        }
        if (row.kind === "file") {
          if (row.backupPath === null || !isInside(workspaceRoot, row.backupPath)) {
            outcome.failedFiles.push({ path: abs, reason: "这条记录里没有可用的备份路径" });
            continue;
          }
          try {
            fs.mkdirs(dirname(abs));
            fs.copy(row.backupPath, abs);
            outcome.restored.push(abs);
          } catch (error) {
            outcome.failedFiles.push({ path: abs, reason: `复制回去失败：${messageOf(error)}` });
          }
          continue;
        }
        if (row.kind === "absent") {
          try {
            fs.remove(abs);
            outcome.removed.push(abs);
          } catch (error) {
            // 那里现在可能是个目录（用户自己建的）：绝不递归删，如实报没撤成
            outcome.failedFiles.push({ path: abs, reason: `删不掉：${messageOf(error)}` });
          }
          continue;
        }
        outcome.failedFiles.push({ path: abs, reason: skipReasonOf(row) });
      }
      return outcome;
    },
  };
}

/** 引擎的类型别名：turn 与路由按结构注入用，不必 import 这个工厂 */
export type FileHistory = ReturnType<typeof createFileHistory>;
