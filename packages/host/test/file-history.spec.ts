import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileSnapshotsRepo, defaultMigrationsDir, migrate, openDb, type Db } from "@hibot/store";
import { createFileHistory, type FileHistoryFs, type PathState } from "../src/file-history.js";

/**
 * 文件历史引擎（B0）。
 *
 * 验收线只有一条：**撤销之后文件与这一轮开始前逐字节一致**。所以正文比较一律用
 * Buffer（`readFileSync` 不带编码），带中文、CRLF、LF 混排都不许有偏差——
 * 用文本读写做备份的实现会在这里当场露馅。
 *
 * 软链与"复制失败"在 Windows 上造不出来（创建软链要管理员权限，磁盘满也没法稳定复现），
 * 那两条靠注入 fs 覆盖（引擎的 fs 就是为这个留的口子）。
 */

let root = "";
let db: Db;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hibot-fh-"));
  db = openDb(":memory:");
  migrate(db, defaultMigrationsDir());
});

afterEach(() => {
  db.close();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // 临时目录留给系统清理
  }
});

function setup(extra: { fs?: FileHistoryFs; now?: () => number } = {}) {
  const repo = createFileSnapshotsRepo(db);
  return { repo, history: createFileHistory({ repo, ...extra }) };
}

/** 写一个文件（自动建父目录），返回绝对路径 */
function write(rel: string, text: string): string {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
  return abs;
}

function bytes(abs: string): Buffer {
  return readFileSync(abs);
}

/**
 * 只在测试里用的 fs：给指定路径定性，并且可以让某次复制失败。
 *
 * 除了 map 里的路径一律抛错——测试要的正是"只走这条分支"，悄悄放过别的路径等于
 * 测了个假的。
 */
function stubFs(input: {
  states: Map<string, PathState | null>;
  failCopyFor?: string;
}): { fs: FileHistoryFs; copied: string[]; removed: string[] } {
  const copied: string[] = [];
  const removed: string[] = [];
  return {
    copied,
    removed,
    fs: {
      state(abs) {
        if (!input.states.has(abs)) throw new Error(`测试没给这个路径定性：${abs}`);
        return input.states.get(abs) ?? null;
      },
      mkdirs: () => undefined,
      copy(from, to) {
        if (from === input.failCopyFor) throw new Error("磁盘满");
        copied.push(to);
      },
      remove(abs) {
        removed.push(abs);
      },
    },
  };
}

describe("一轮改 3 个文件：撤销回到这一轮开始前", () => {
  it("内容逐字节一致（中文 + CRLF + LF 混排），备份落在 .backup/<run>/<相对路径>", () => {
    const originals: Record<string, string> = {
      "a.txt": "第一行\r\n第二行\r\n",
      "sub/b.md": "中文内容，CRLF\r\n和 LF\n混在一起\n",
      "c.json": '{"键":"值","emoji":"🙂"}',
    };
    const paths = Object.entries(originals).map(([rel, text]) => [rel, write(rel, text)] as const);
    const { repo, history } = setup();
    history.beginRun("run-1");

    for (const [, abs] of paths) expect(history.trackEdit("run-1", abs, root).kind).toBe("file");
    // 备份按 run 分目录、保留相对路径结构
    expect(repo.listByRun("run-1").map((row) => row.backupPath)).toEqual([
      join(root, ".backup", "run-1", "a.txt"),
      join(root, ".backup", "run-1", "sub", "b.md"),
      join(root, ".backup", "run-1", "c.json"),
    ]);

    // 把三个文件都改坏（模拟这一轮的编辑）
    for (const [, abs] of paths) writeFileSync(abs, "改坏了", "utf8");

    const outcome = history.revertRun("run-1", root);
    expect(outcome.failedFiles).toEqual([]);
    expect(outcome.restored).toHaveLength(3);
    for (const [rel, abs] of paths) {
      expect(bytes(abs), rel).toEqual(Buffer.from(originals[rel] ?? "", "utf8"));
    }
  });

  it("这一轮新建的文件被删掉，用户原本就有的（没记过的）文件一根汗毛都不动", () => {
    const keep = write("keep.txt", "用户的文件");
    const untouched = write("untouched.txt", "没被这一轮碰过");
    const { history } = setup();

    const created = join(root, "created.txt");
    expect(history.trackEdit("run-2", created, root).kind).toBe("absent");
    history.trackEdit("run-2", keep, root);
    writeFileSync(created, "新写的内容", "utf8");
    writeFileSync(keep, "被改过了", "utf8");

    const outcome = history.revertRun("run-2", root);
    expect(outcome.removed).toEqual([created]);
    expect(existsSync(created)).toBe(false);
    expect(readFileSync(keep, "utf8")).toBe("用户的文件");
    // 没记录过的文件不在回放范围里：撤销只碰这一轮记过的路径
    expect(readFileSync(untouched, "utf8")).toBe("没被这一轮碰过");
    expect(outcome.failedFiles).toEqual([]);
  });

  it("同一 run 同一文件改 3 次：表里只有 1 条，撤销回到的是开始前而不是第二步", () => {
    const abs = write("same.txt", "v0");
    const { repo, history } = setup();

    expect(history.trackEdit("run-3", abs, root).kind).toBe("file");
    writeFileSync(abs, "v1", "utf8");
    // 第二次、第三次进来都不该重新备份：否则备份的是"已经改过一次的内容"
    expect(history.trackEdit("run-3", abs, root).kind).toBe("file");
    writeFileSync(abs, "v2", "utf8");
    history.trackEdit("run-3", abs, root);

    const rows = repo.listByRun("run-3");
    expect(rows).toHaveLength(1);
    const backupPath = rows[0]?.backupPath ?? "";
    expect(readFileSync(backupPath, "utf8")).toBe("v0");

    writeFileSync(abs, "v3", "utf8");
    history.revertRun("run-3", root);
    expect(readFileSync(abs, "utf8")).toBe("v0");
  });
});

describe("四态里最不能猜的那三种", () => {
  it("目录记成 unsupported：撤销不删目录、不删里面的文件，并计入 failedFiles", () => {
    mkdirSync(join(root, "build"));
    write("build/a.js", "产物");
    const { history } = setup();

    const result = history.trackEdit("run-4", join(root, "build"), root);
    expect(result.kind).toBe("unsupported");
    expect(result.note).toContain("目录");

    const outcome = history.revertRun("run-4", root);
    expect(outcome.restored).toEqual([]);
    expect(outcome.removed).toEqual([]);
    expect(outcome.failedFiles).toHaveLength(1);
    expect(outcome.failedFiles[0]?.reason).toContain("目录");
    // 关键：目录被当成 absent 去删是不可逆的破坏
    expect(readFileSync(join(root, "build", "a.js"), "utf8")).toBe("产物");
  });

  it("软链记成 unsupported：撤销一个字节都不碰它，并计入 failedFiles", () => {
    const link = join(root, "link.txt");
    const { fs, copied, removed } = stubFs({ states: new Map<string, PathState | null>([[link, "symlink"]]) });
    const { history } = setup({ fs });

    const result = history.trackEdit("run-5", link, root);
    expect(result.kind).toBe("unsupported");
    const outcome = history.revertRun("run-5", root);
    expect(outcome.failedFiles.map((item) => item.path)).toEqual([link]);
    expect(outcome.failedFiles[0]?.reason).toContain("软链");
    // 没复制、没删除：软链的"撤销"只能是"不碰它"
    expect(copied).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("复制失败记成 backup-failed：原因落库，撤销时如实说回不去", () => {
    const abs = join(root, "big.bin");
    const { fs } = stubFs({
      states: new Map<string, PathState | null>([[abs, "file"]]),
      failCopyFor: abs,
    });
    const { repo, history } = setup({ fs });

    const result = history.trackEdit("run-6", abs, root);
    expect(result.kind).toBe("backup-failed");
    expect(result.note).toContain("磁盘满");
    // 落库了才算"没被静默跳过"
    expect(repo.listByRun("run-6")[0]?.reason).toBe("磁盘满");

    const outcome = history.revertRun("run-6", root);
    expect(outcome.restored).toEqual([]);
    expect(outcome.failedFiles[0]?.reason).toContain("磁盘满");
  });
});

describe("安全边界", () => {
  it("工作区外的路径直接拒绝：../ 不能让撤销删到工作区外面去", () => {
    const { history } = setup();
    expect(() => history.trackEdit("run-7", resolve(root, "..", "evil.txt"), root)).toThrow(/工作区外/);
    expect(() => history.trackEdit("run-7", "/etc/passwd", root)).toThrow(/工作区外/);
  });

  it("记录里混进工作区外的路径时，撤销也不照做（只信表是不够的）", () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "hibot-fh-outside-"));
    const outsideFile = join(outsideDir, "keep.txt");
    writeFileSync(outsideFile, "工作区外的文件", "utf8");
    try {
      const { repo, history } = setup();
      repo.record({
        runId: "run-8",
        absPath: outsideFile,
        kind: "file",
        backupPath: join(root, "a.txt"),
        createdAt: 1,
      });
      const outcome = history.revertRun("run-8", root);
      expect(outcome.failedFiles[0]?.reason).toContain("工作区外");
      expect(readFileSync(outsideFile, "utf8")).toBe("工作区外的文件");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("run_id 会拼进备份路径：带 ../ 的直接拒绝", () => {
    const { history } = setup();
    expect(() => history.beginRun("../evil")).toThrow(/runId 不合法/);
    expect(() => history.beginRun("run.1")).toThrow(/runId 不合法/);
    // 合法的不预建目录：一轮没改文件时不该在工作区里留下空壳
    history.beginRun("run-9");
    expect(existsSync(join(root, ".backup", "run-9"))).toBe(false);
  });
});
