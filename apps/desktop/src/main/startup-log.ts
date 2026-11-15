import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 启动期日志（HIB-006）。
 *
 * 只依赖 node:fs，故意不碰 electron-log / pino：P-01 的教训是启动失败往往发生在
 * 任何日志库初始化之前，尤其是"拿不到单实例锁"——那条路径上正式日志根本不存在。
 * 所以这里每一行都同步直写，宁可粗糙也不能漏掉现场。
 */

/** 只留最近 20 份：启动日志是排障用的短命文件，无限攒会把用户的磁盘占满（《06》§1.4） */
const KEEP_FILES = 20;
const FILE_PREFIX = "startup-";

export interface StartupLogOptions {
  /** 显式日志目录；不传时按 HIBOT_HOME/logs → ~/.hibot/logs 解析 */
  dir?: string;
  /** 测试注入的时钟；同时决定文件名与行首时间 */
  now?: () => number;
  /** 测试注入的 pid：文件名里带它是为了区分同时启动的多个实例 */
  pid?: number;
}

export interface StartupLog {
  /** 最终落盘的文件路径；即使写不进去也会返回一个可展示给用户的候选路径 */
  file: string;
  stage(name: string, detail?: Record<string, unknown>): void;
  close(): void;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 与 14 位时间戳保持文件名可排序：yyyyMMdd-HHmmss */
function stampOf(at: number): string {
  const d = new Date(at);
  return (
    String(d.getFullYear()) +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    "-" +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

/** 默认目录要和宿主保持一致：HIBOT_HOME 优先，否则 ~/.hibot（startHost 的默认值） */
function defaultLogDir(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ".";
  return join(process.env.HIBOT_HOME ?? join(home, ".hibot"), "logs");
}

/** 先建目录再试写空文件：只判 mkdir 成功不够，目录存在但没写权限是更常见的情况 */
function ensureWritable(dir: string, file: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, "", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 清理旧文件：按文件名排序等价于按时间排序，删除失败的（被占用/权限）直接跳过 */
function prune(dir: string, keepFile: string): void {
  try {
    const names = readdirSync(dir)
      .filter((name) => name.startsWith(FILE_PREFIX) && name.endsWith(".log"))
      .toSorted();
    const stale = names.slice(0, Math.max(0, names.length - KEEP_FILES));
    for (const name of stale) {
      const file = join(dir, name);
      if (file === keepFile) continue;
      try {
        unlinkSync(file);
      } catch {
        // 删不掉就留着：排障工具不能因为清理旧文件失败影响启动
      }
    }
  } catch {
    // 目录读不了也不影响本次写日志
  }
}

export function createStartupLog(options: StartupLogOptions = {}): StartupLog {
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const name = FILE_PREFIX + stampOf(now()) + "-" + String(pid) + ".log";

  const preferred = options.dir ?? defaultLogDir();
  const fallback = join(tmpdir(), "hibot-logs");
  let dir = preferred;
  let file = join(preferred, name);
  let writable = ensureWritable(preferred, file);

  if (!writable) {
    // 数据目录不可写（只读盘、企业策略）时退到系统临时目录：至少让用户能拿到一份现场
    dir = fallback;
    file = join(fallback, name);
    writable = ensureWritable(fallback, file);
  }

  if (writable) prune(dir, file);

  let closed = false;
  return {
    file,
    stage(stageName, detail) {
      if (closed || !writable) return;
      try {
        const payload = detail === undefined ? "{}" : JSON.stringify(detail);
        appendFileSync(file, "[" + new Date(now()).toISOString() + "] boot:" + stageName + " " + payload + "\n", {
          mode: 0o600,
        });
      } catch {
        // 写失败一律吞掉：这是排障工具，不能反过来把应用搞崩（P-01）
      }
    },
    close() {
      closed = true;
    },
  };
}
