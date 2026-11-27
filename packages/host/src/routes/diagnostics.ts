import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { API_PREFIX, PROTOCOL_VERSION, makeProblem, type HealthResponse } from "@hibot/protocol";
import {
  buildDiagnostics,
  describeSecretHit,
  diagnosticsFileName,
  type DbStats,
  type DirEntry,
  type RuntimePlatform,
} from "../diagnostics.js";
import { createZip } from "../zip.js";

/**
 * 诊断包导出（M3「可靠」）：GET /v1/diagnostics → 一个 zip。
 *
 * 只做"打包"这一件事，内容清单与密钥扫描在 diagnostics.ts（纯逻辑、已单测）。
 * 这里负责三样真实世界的东西：读文件、查库、把结果变成一个 HTTP 响应。
 *
 * 依赖通过参数注入，与 routes/update.ts、routes/budget.ts 同一套写法。
 */
export interface DiagnosticsRouteDeps {
  /** 数据目录：日志在 <dataDir>/logs，配置在 <dataDir>/*.json，库在 <dataDir>/hibot.db */
  dataDir: string;
  version: string;
  /** 宿主启动时间（epoch ms）：meta.json 里的 uptimeMs 由它算 */
  startedAt: number;
  /** schema 版本，与 /v1/health 报的是同一个数 */
  dbVersion: number;
  /** 搜索走的是哪条路；宿主有就带上，没有就不报（HealthResponse 里它是可选的） */
  searchMode?: "fts5" | "like";
  /** 出包时间源。测试要固定时钟；生产不传 = Date.now() */
  now?: () => number;
  /** 表行数统计。测试要造"读不到库"的场景；生产不传 = 打开 <dataDir>/hibot.db 数一遍 */
  dbStats?: () => DbStats | null;
}

/**
 * 读一个文本文件，读不到就返回 null。
 *
 * 不存在 / 没权限 / 是目录——对诊断包来说都是"这份附件没有"，不值得区分：
 * 区分出来只会让一个本可以说"包导出来了（少了 utf-8 的日志）"的操作变成失败。
 */
function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 列一个目录里的文件（含 mtime）。目录不存在就是空——日志目录被清空过是常事 */
function listDir(dir: string): DirEntry[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => ({
        name: entry.name,
        mtimeMs: statSync(join(dir, entry.name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
      }));
  } catch {
    return [];
  }
}

/**
 * 每张表的行数。
 *
 * **另开一个连接**而不是复用宿主那个：宿主手里没有把 Db 暴露给路由（它属于 index.ts 的装配层），
 * 而为了这个诊断接口去改 BuildAppOptions 会让 app.ts 的并行改动互相冲突。另开连接是安全的：
 * 只读查询、用完即关、busy_timeout 限时，宿主写它的、这边只数行数。
 *
 * 只报行数、不查内容（《06》§4.1）：一次故障排查不需要知道用户聊了什么。
 */
export function readTableStats(dataDir: string): DbStats | null {
  const path = join(dataDir, "hibot.db");
  // 不存在就别打开：DatabaseSync 会顺手建一个空文件，在数据目录里留下一个假的库
  if (!existsSync(path)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path);
    /**
     * 默认 busy_timeout 是 0：宿主正在写 WAL 时这次查询会立刻失败，
     * 而"导出诊断包"恰恰是用户遇到问题时点的，那时库最忙。2 秒足够让日常写入让开，
     * 又不会让界面转圈到以为卡死。
     */
    db.exec("PRAGMA busy_timeout = 2000");
    const versionRow = db.prepare("PRAGMA user_version").get();
    const rawVersion = versionRow?.["user_version"];
    const schemaVersion = typeof rawVersion === "number" ? rawVersion : 0;

    /**
     * FTS5 的虚表在 sqlite_master 里还会带一堆影子表（_data/_idx/_content/_docsize/_config），
     * 行数与虚表本身重复。列出来只会让排障的人多问一句「这是什么」，所以按 USING fts5 认出来跳过。
     */
    const shadowPrefixes: string[] = [];
    const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    for (const row of rows) {
      const name = row["name"];
      const sql = row["sql"];
      if (typeof name === "string" && typeof sql === "string" && /USING\s+fts5/i.test(sql)) shadowPrefixes.push(`${name}_`);
    }

    const tables: Record<string, number> = {};
    for (const row of rows) {
      const name = row["name"];
      if (typeof name !== "string") continue;
      // sqlite_ 开头是 SQLite 自己维护的表（sqlite_sequence 等），不是我们的数据
      if (name.startsWith("sqlite_")) continue;
      if (shadowPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      // 表名来自 sqlite_master，不是请求参数；双引号转义只是把「绝不拼出坏 SQL」变成结构上成立
      const quoted = name.replaceAll('"', '""');
      const countRow = db.prepare(`SELECT COUNT(*) AS n FROM "${quoted}"`).get();
      const rawCount = countRow?.["n"];
      tables[name] = typeof rawCount === "number" ? rawCount : 0;
    }
    return { schemaVersion, tables };
  } catch {
    // 库被锁 / 损坏 / 版本不认识：诊断包里少一份统计，比整个诊断包导不出来强
    return null;
  } finally {
    db?.close();
  }
}

/** 运行环境。Electron 版本只有跑在桌面端时才有，纯宿主（CLI）没有 */
function runtimePlatform(): RuntimePlatform {
  const electron: string | undefined = process.versions.electron;
  return {
    os: process.platform,
    arch: process.arch,
    node: process.version,
    electron: electron ?? null,
  };
}

/** 把 /v1/health 那份数据原样带进包：用户报了问题，第一件事是看宿主自认为健康不健康 */
function buildHealth(deps: DiagnosticsRouteDeps, now: number): HealthResponse {
  const health: HealthResponse = {
    status: "ok",
    version: deps.version,
    dbVersion: deps.dbVersion,
    // 时钟被用户往回调过时 uptimeMs 会变成负数，schema 里是 nonnegative，这里夹一下
    uptimeMs: Math.max(0, now - deps.startedAt),
    protocolVersion: PROTOCOL_VERSION,
  };
  return deps.searchMode === undefined ? health : { ...health, search: deps.searchMode };
}

export function createDiagnosticsRoutes(deps: DiagnosticsRouteDeps): Hono {
  const routes = new Hono();

  /**
   * 导出诊断包。
   *
   * 失败只有一种：扫描到疑似密钥。那时**整包不生成**（不是删掉那一行）——
   * 命中说明某处的日志或配置里真的有一把密钥，交给用户一个"洗过"的包等于把这个
   * 泄漏点藏起来。宁可让他导不出来，也不能让他把密钥发出去（《05》§3.2）。
   */
  routes.get(`${API_PREFIX}/diagnostics`, async (c) => {
    const now = deps.now?.() ?? Date.now();
    const bundle = await buildDiagnostics({
      version: deps.version,
      dataDir: deps.dataDir,
      now,
      platform: runtimePlatform(),
      health: buildHealth(deps, now),
      readTextFile,
      listDir,
      dbStats: deps.dbStats ?? (() => readTableStats(deps.dataDir)),
    });

    if (bundle.blocked !== undefined) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: describeSecretHit(bundle.blocked) }), 400);
    }

    const bytes = createZip(bundle.entries);
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "application/zip",
        // 文件名带时间戳：用户一天里导两次，不该在下载目录里互相覆盖
        "content-disposition": `attachment; filename="${diagnosticsFileName(now)}"`,
        "content-length": String(bytes.byteLength),
        /**
         * 绝不缓存：这个 URL 不变，缓存住的话第二次点"导出诊断包"拿到的还是上一次的包
         * （用户以为是新的，发给我们的却是故障发生前的日志）。
         */
        "cache-control": "no-store",
      },
    });
  });

  return routes;
}