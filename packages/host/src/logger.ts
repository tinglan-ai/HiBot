/**
 * 宿主日志：pino 写 JSON Lines，轮转与保留期自己实现，落盘前强制脱敏。
 *
 * 为什么轮转自己做：规则只有"10MB 上限 + 4 个归档"这一条（《06》§1.3），
 * 三十行代码换掉一个依赖；而且只有自己拿着 write()，才能保证"进磁盘的那一行"已经洗过——
 * pino 的 redact 只能按字段路径配，挡不住自由文本里夹着的一个 sk- token。
 */
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";

/** 单文件 10MB：再大文本编辑器就打不开了（《06》§1.3） */
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
/** 保留 7 天：本地应用使用频率极不均匀，按大小轮转 + 按天清理是《06》§1.3 的结论 */
const DEFAULT_KEEP_DAYS = 7;
/** 归档上限 main.1~main.4：加上当前文件，磁盘占用封顶 50MB */
const MAX_ARCHIVES = 4;
/** 一天的毫秒数：保留期只认自然日 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** pino 认可的级别；level 来自用户可编辑的配置，拼错不能把宿主启动打崩 */
const LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);

/**
 * 按前缀识别密钥。前缀之后再要求 8 位，是为了不把 risk-based 这类普通词误当密钥；
 * 真正要挡住的是厂商 key（sk- / ghp_ / xoxb- / AKIA）。
 */
const TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|xoxb-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{8,})/g;

/** Authorization 头整段抹掉：连头名一起换，否则"Bearer 后面还有东西"本身就是信息 */
const BEARER_RE = /(?:\bAuthorization\s*:\s*)?\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

/** 字段名本身是敏感名时值直接换掉：这类字段名比内容更可信（《02》§7.3 红名单） */
const SECRET_KEY_RE = /^(?:api_?key|authorization|token|password)$/i;

/** 家目录折叠：Windows 的 C:\Users\<用户>、macOS 的 /Users/<用户>、Linux 的 /home/<用户> 一律收成 ~ */
const WIN_HOME_RE = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+([\\/])?/gi;
const POSIX_HOME_RE = /\/(?:Users|home)\/[^/\s"']+(\/)?/g;

/** 密钥只留"能认出是哪一把"的头部 3 位与尾部 4 位，中间全抹（《02》§7.3） */
function maskToken(token: string): string {
  return `${token.slice(0, 3)}***${token.slice(-4)}`;
}

/** 折叠家目录时连分隔符一起吃掉，才能得到规范的 ~/xxx 而不是 ~\xxx */
function foldHome(separator: string | undefined): string {
  return separator ? "~/" : "~";
}

function scrubText(text: string): string {
  return text
    .replace(BEARER_RE, "Bearer ***")
    .replace(TOKEN_RE, maskToken)
    .replace(WIN_HOME_RE, (_match, separator: string | undefined) => foldHome(separator))
    .replace(POSIX_HOME_RE, (_match, separator: string | undefined) => foldHome(separator));
}

/**
 * 递归洗数据。日志字段是调用方随手拼的，深一层就有一层泄漏的机会，
 * 所以按值递归而不是按配置列路径。
 */
function scrub(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);

  // 错误对象走自己的形状：堆栈里可能带着含 token 的 URL，pino 的 err 序列化器不洗内容
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubText(value.message),
      stack: value.stack === undefined ? undefined : scrubText(value.stack),
    };
  }

  if (Array.isArray(value)) return value.map(scrub);

  // 只拆纯对象；Date / Buffer / Map 这类交给 pino 的默认序列化，拆了反而会丢信息
  if (value !== null && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype === Object.prototype || prototype === null) {
      const cleaned: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        cleaned[key] = SECRET_KEY_RE.test(key) ? "***" : scrub(item);
      }
      return cleaned;
    }
  }

  return value;
}

function scrubFields(fields: Record<string, unknown>): Record<string, unknown> {
  return scrub(fields) as Record<string, unknown>;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
  close(): Promise<void>;
}

export interface CreateLoggerOptions {
  /** 日志目录，不存在会建 */
  dir: string;
  /** pino 级别，默认 info */
  level?: string;
  /** 单文件上限，默认 10MB */
  maxBytes?: number;
  /** 保留天数，默认 7 天 */
  keepDays?: number;
}

interface LogState {
  dir: string;
  file: string;
  maxBytes: number;
  bytes: number;
  degraded: boolean;
  closed: boolean;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 降级只做一次：磁盘坏了不能每行都往 stderr 刷提示，但也不能一声不响地丢日志 */
function degrade(state: LogState, error: unknown): void {
  if (state.degraded) return;
  state.degraded = true;
  const note = scrubText(`[hibot] 日志写入失败，已降级为只输出到 stderr：${describeError(error)}`);
  process.stderr.write(`${note}\n`);
}

/**
 * 归档依次后移，最旧的丢掉；主文件换成 main.1.log。
 *
 * ponytail: 假设只有一个宿主进程在写这个目录（执行器子进程各写自己的 *-<pid>.log，见《06》§1.1）；
 * 要支持多进程写同一文件时，得换成追加打开 + 重命名前加文件锁。
 */
function rotate(dir: string): void {
  rmSync(join(dir, `main.${MAX_ARCHIVES}.log`), { force: true });
  for (let index = MAX_ARCHIVES - 1; index >= 1; index -= 1) {
    const from = join(dir, `main.${index}.log`);
    if (statSync(from, { throwIfNoEntry: false }) !== undefined) {
      renameSync(from, join(dir, `main.${index + 1}.log`));
    }
  }
  const main = join(dir, "main.log");
  // 文件被用户/清理工具删掉时不能抛：一抛就会误判成"磁盘坏了"而永久降级
  if (statSync(main, { throwIfNoEntry: false }) !== undefined) {
    renameSync(main, join(dir, "main.1.log"));
  }
}

/** 启动时清掉过期日志：保留期治的是"很久没打开过的旧文件"，文件大小由轮转管 */
function pruneExpired(dir: string, keepDays: number): void {
  const cutoff = Date.now() - keepDays * DAY_MS;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".log")) continue;
    const file = join(dir, name);
    const mtime = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY;
    if (mtime < cutoff) unlinkSync(file);
  }
}

/** 同步写：日志的价值就在于崩溃前那几行还在盘上，异步缓冲会在进程被杀时丢掉它们 */
function writeLine(state: LogState, line: string): void {
  if (state.degraded) {
    process.stderr.write(line);
    return;
  }

  const size = Buffer.byteLength(line);
  try {
    if (state.bytes > 0 && state.bytes + size > state.maxBytes) {
      rotate(state.dir);
      state.bytes = 0;
    }
    appendFileSync(state.file, line, { mode: 0o600 });
    state.bytes += size;
  } catch (error) {
    // 磁盘满 / 权限不足：宿主还得继续跑，退化成 stderr，并且只说一次
    degrade(state, error);
    process.stderr.write(line);
  }
}

type Level = "debug" | "info" | "warn" | "error";

function wrap(raw: pino.Logger, state: LogState): Logger {
  // pino 的日志方法靠 this，抽出来会丢上下文，所以按级别先绑好
  const write: Record<Level, (fields: Record<string, unknown> | undefined, msg: string) => void> = {
    debug: (fields, msg) => (fields ? raw.debug(fields, msg) : raw.debug(msg)),
    info: (fields, msg) => (fields ? raw.info(fields, msg) : raw.info(msg)),
    warn: (fields, msg) => (fields ? raw.warn(fields, msg) : raw.warn(msg)),
    error: (fields, msg) => (fields ? raw.error(fields, msg) : raw.error(msg)),
  };

  const emit = (level: Level, msg: string, fields?: Record<string, unknown>): void => {
    // 级别没开就不洗数据：debug 关着时不该为一行日志付递归成本
    if (state.closed || !raw.isLevelEnabled(level)) return;
    write[level](fields ? scrubFields(fields) : undefined, scrubText(msg));
  };

  return {
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    child: (bindings) => wrap(raw.child(scrubFields(bindings)), state),
    close: () => {
      state.closed = true;
      return Promise.resolve();
    },
  };
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const level = options.level !== undefined && LEVELS.has(options.level) ? options.level : "info";
  const state: LogState = {
    dir: options.dir,
    file: join(options.dir, "main.log"),
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    bytes: 0,
    degraded: false,
    closed: false,
  };

  try {
    mkdirSync(state.dir, { recursive: true });
    pruneExpired(state.dir, options.keepDays ?? DEFAULT_KEEP_DAYS);
    // 接着上次的大小继续算，否则重启后要等文件长到两倍上限才轮转
    state.bytes = statSync(state.file, { throwIfNoEntry: false })?.size ?? 0;
  } catch (error) {
    // 数据目录不可写不该阻止宿主启动：日志是辅助，不是功能
    degrade(state, error);
  }

  const raw = pino(
    {
      level,
      // 不写 hostname：主机名属于"绝不进日志"的字段（《05》§5.2）
      base: null,
      // 级别用字符串而不是 pino 默认的数字，看板按名字聚合更方便
      formatters: { level: (label: string) => ({ level: label }) },
    },
    {
      write(line: string): void {
        if (!state.closed) writeLine(state, line);
      },
    },
  );

  return wrap(raw, state);
}
