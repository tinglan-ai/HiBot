/**
 * 诊断包的内容与安全扫描（M3）。
 *
 * 这里**只做纯逻辑**：读文件、列目录、查表行数全部由调用方注入，所以整份清单、脱敏
 * 与密钥扫描都能在没有磁盘、没有数据库的情况下单测。真正碰 fs 与 sqlite 的那几行
 * 在 routes/diagnostics.ts。
 *
 * 产品语义：用户遇到问题，在设置里点「导出诊断包」，把这个 zip 发给开发者排障。
 * 因此它必须**有足够的上下文**（版本、配置、日志、表行数），同时又**绝不能带密钥**——
 * 后者是《05-安全与隐私》§3.2 的第三条红线，宁可导不出来，也不能导出去。
 */
import { join } from "node:path";
import type { HealthResponse } from "@hibot/protocol";
import type { ZipEntry } from "./zip.js";

/**
 * 带几份日志：当前文件 + 两份轮转。
 *
 * 三份而不是七天的全部：一次崩溃的现场通常在最新的几百行里，而包越大用户越难发出去
 * （邮件附件、聊天窗口都会拦）。旧的那几份还在本地，真需要再单独要。
 */
export const LOG_ENTRY_LIMIT = 3;

/** 单个日志文件的上限。宿主轮转在 10MB，1MB 足够装下一次崩溃前后的上下文 */
export const LOG_ENTRY_MAX_BYTES = 1024 * 1024;

/** 宿主直接写的日志：main.log 与 main.1~4.log。其余 .log 是执行器子进程写的命令输出 */
const HOST_LOG_RE = /^main(?:\.\d+)?\.log$/;

/** 目录项。mtimeMs 用来挑"最近的几个"：轮转文件名是 main.1.log，按名字排与实际新旧不符 */
export interface DirEntry {
  name: string;
  mtimeMs: number;
}

/** 数据库统计：只有数字，没有任何内容（《06》§4.1 的 db-stats） */
export interface DbStats {
  schemaVersion: number;
  /** 表名 → 行数 */
  tables: Record<string, number>;
}

/** 运行环境：用户报了问题，第一件事是确认"你那边是什么版本、什么系统" */
export interface RuntimePlatform {
  os: string;
  arch: string;
  node: string;
  /** 浏览器里跑的是纯宿主，没有 Electron；那时为 null */
  electron: string | null;
}

export interface DiagnosticsDeps {
  version: string;
  dataDir: string;
  /** 出包时间（epoch ms）。注入而不是 Date.now()：包里的时间戳要能测 */
  now: number;
  platform: RuntimePlatform;
  /** 宿主此刻的 /v1/health 那份数据 */
  health: HealthResponse;
  /** 读文本文件；不存在或读不了返回 null（缺文件是常态，不是错误） */
  readTextFile(path: string): string | null;
  /** 列目录；不存在返回空数组 */
  listDir(dir: string): DirEntry[];
  /** 每张表的行数；读不到数据库时返回 null */
  dbStats(): DbStats | null;
}

/**
 * 密钥扫描的命中结果。
 *
 * **故意不含命中的那串字符**：错误信息会显示给用户、会进日志、会出现在截图里，
 * 把它带出来等于用一份"报错"泄漏一次密钥。只报规则名与位置，足够定位代码里的泄漏点。
 */
export interface SecretHit {
  rule: string;
  file: string;
  line: number;
}

export interface DiagnosticsBundle {
  entries: ZipEntry[];
  /** 命中疑似密钥时整包作废：entries 为空，导出中止 */
  blocked?: SecretHit;
}

/**
 * 三条密钥模式，与《06》§4.3 的第 3 步对齐。
 *
 * 阈值取得比"厂商真密钥"短一点也不行：短了会命中普通单词（误报会让用户永远导不出包），
 * 长了会漏掉截断的密钥。20 / 20 / 16 这三个数是设计文档定的，不在这里自己调。
 */
const SECRET_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "sk- 开头的 API Key", pattern: /sk-[A-Za-z0-9_-]{20,}/g },
  { name: "Bearer 认证头", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/g },
  { name: "api_key 赋值", pattern: /api[_-]?key["'\s:=]+[A-Za-z0-9_-]{16,}/gi },
];

/** 配置里这些键名的值换成 ***：名字比内容可信，字段名对上了就直接抹 */
const SECRET_FIELD_RE = /^(?:api[_-]?key|apikey|token|secret|password|authorization)$/i;

/** 要带的配置文件。**存在才带**：个人版没有 policy.json，不该在包里出现一个空壳 */
const CONFIG_FILES = ["update.json", "policy.json", "budget.json", "ui.json"] as const;

/** 家目录折叠：与日志脱敏同一套正则（Windows 上写成 %USERPROFILE%，POSIX 折叠成 ~） */
const WIN_HOME_RE = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/gi;
const POSIX_HOME_RE = /\/(?:Users|home)\/[^/\s"']+/g;

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/**
 * 路径脱敏。
 *
 * 用户名不能进包（《05》§3.2「用户名/主机名/IP 永不进导出包」），但**目录结构要保留**——
 * 排障要知道"数据目录在哪、里面有没有 logs"，而 %USERPROFILE%\.hibot 这两样都留着。
 */
export function redactHome(path: string): string {
  return path.replace(WIN_HOME_RE, "%USERPROFILE%").replace(POSIX_HOME_RE, "~");
}

/** 两位补零：本地时间是自己拼出来的，没有现成的格式化器可用 */
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 文件给人看的时间：本地时区，不写 UTC 的 Z（用户对不上自己几点导的） */
function localStamp(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** 文件名里的紧凑时间戳：hibot-diag-20261127-194500.zip */
export function diagnosticsFileName(now: number): string {
  const date = new Date(now);
  const day = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  const clock = `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return `hibot-diag-${day}-${clock}.zip`;
}

/**
 * 递归脱敏 JSON。
 *
 * 值也要看：配置里出现过用户把密钥直接写在 baseURL 里（https://sk-xxx@gateway/）的情况，
 * 那种位置没有"敏感字段名"可匹配，只能靠后面的正则扫描兜住。这里先按字段名抹一遍，
 * 是为了让最常见的形态（{"apiKey": "..."}）在包里根本不存在。
 */
function redactJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJson);
  if (value !== null && typeof value === "object") {
    const cleaned: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      cleaned[key] = SECRET_FIELD_RE.test(key) ? "***" : redactJson(item);
    }
    return cleaned;
  }
  return value;
}

/**
 * 配置文件进包前的处理：能解析就脱敏后重新排版，解析不了就原样带。
 *
 * 坏 JSON 原样带是刻意的：一份读不出来的配置本身就是排障线索，替用户"修好"会让开发者
 * 看到一个他那边根本不存在的样子。原样带出去的风险由导出前的密钥扫描兜住。
 */
export function redactConfigText(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  return `${JSON.stringify(redactJson(parsed), null, 2)}\n`;
}

/**
 * 取日志的**尾部**并截到字节上限。
 *
 * 取尾部而不是头部：崩溃前的上下文在文件末尾，截掉头等于把最该看的部分扔掉。
 * 起点会跳到下一行的行首——从一个多字节字符或半行 JSON 中间开始，解码出来是一段乱码，
 * 排障的人会以为是日志本身坏了。
 */
export function tailText(text: string, maxBytes: number): Uint8Array {
  const bytes = ENCODER.encode(text);
  if (bytes.length <= maxBytes) return bytes;
  let start = bytes.length - maxBytes;
  // 0x0a = \n：停在行中间就往后挪到下一行开头，宁可少一点也别让第一行是半截
  while (start < bytes.length && bytes[start] !== 0x0a) start += 1;
  if (start < bytes.length) start += 1;
  // 单行比上限还长（正常不会发生）：整段截断，总比返回空文件好
  return start >= bytes.length ? bytes.subarray(bytes.length - maxBytes) : bytes.subarray(start);
}

function textEntry(name: string, text: string): ZipEntry {
  return { name, data: ENCODER.encode(text) };
}

/**
 * 扫描所有 entry，返回第一条命中。
 *
 * 只报第一条：反正整包都要作废，列出十条只会让人觉得"到处都漏了"。
 * 命中的内容一个字都不进返回值（见 SecretHit 的注释）。
 */
export function scanSecrets(entries: readonly ZipEntry[]): SecretHit | null {
  for (const entry of entries) {
    const text = DECODER.decode(entry.data);
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      for (const rule of SECRET_RULES) {
        // 正则带 g，跨行复用必须把 lastIndex 归零，否则第二行开始会漏检
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(line)) return { rule: rule.name, file: entry.name, line: index + 1 };
      }
    }
  }
  return null;
}

/** 命中时给用户看的那句话：说清位置与规则，但**不含命中的内容本身** */
export function describeSecretHit(hit: SecretHit): string {
  return `诊断包里检测到疑似密钥（${hit.rule}，${hit.file} 第 ${hit.line} 行），已中止导出。这不是你的操作问题：请把这句话反馈给我们，代码里有一个该修的地方。`;
}

function readmeText(input: { version: string; now: number; entryNames: readonly string[] }): string {
  const listing = input.entryNames.map((name) => `  ${name}`).join("\n");
  return [
    "HiBot 诊断包",
    "=============",
    "",
    "这是什么",
    "  这是从你的电脑上导出的一份运行状况快照，用来帮开发者定位问题。",
    "  它不是对话备份，也不是数据导出——解压后没有任何一行聊天内容。",
    "",
    `版本：${input.version}`,
    `生成时间：${localStamp(input.now)}`,
    "",
    "里面有什么",
    listing,
    "",
    "不含密钥与对话内容",
    "  密钥库（secrets/）、聊天记录、工作区文件、附件、数据库本体都不在这个包里。",
    "  配置里的密钥字段已替换成 ***；打包前还会把整包扫一遍，",
    "  一旦发现疑似密钥就中止导出——所以你手上的这个包一定是干净的。",
    "",
    "怎么用",
    "  把这个 zip 直接拖给帮你排障的开发者。它包含你的运行日志，发送前请自己确认一遍。",
    "",
  ].join("\n");
}

function notIncludedText(): string {
  return [
    "下面这些东西**故意没有**放进诊断包（《06》§4.2）：",
    "",
    "secrets/            密钥库。诊断包永远不带密钥，一条都不带。",
    "hibot.db            数据库本体（含全部对话与审计记录）。只带 stats.json 里的行数。",
    "hibot.db-wal/-shm   数据库的临时日志。",
    "blobs/              头像等上传的二进制文件。",
    "blobs-images/       生图结果的二进制文件。",
    "workspace/          工作区里的文件（用户自己的文档）。",
    "*.bin               所有二进制密钥文件。",
    "对话内容            prompt、模型回复、工具参数与结果，一条都不带。",
    "用户名/主机名/IP    路径里的用户名折叠成 %USERPROFILE%，主机名与 IP 不入包。",
    "",
  ].join("\n");
}

/**
 * 组装整份诊断包。
 *
 * 顺序即用户在解压工具里看到的顺序：先读 README 再翻 logs，最后是那份"没带什么"的清单。
 * 任何一份附件读不到都只是少一个文件——**只有密钥命中会让整包作废**。
 */
export async function buildDiagnostics(deps: DiagnosticsDeps): Promise<DiagnosticsBundle> {
  const logDir = join(deps.dataDir, "logs");
  /**
   * 最近的几份日志。
   *
   * 调用方保证 listDir 不抛（目录不存在 → 空数组）：日志目录被用户清空是很常见的事，
   * 它不该让"导出诊断包"整个失败——那正是用户最需要它的时候。
   */
  const logs = deps
    .listDir(logDir)
    .filter((entry) => entry.name.endsWith(".log"))
    .toSorted((left, right) => {
      // 宿主的 main*.log 排在前面：子进程日志再多，也不该把宿主自己的日志挤出包
      const leftHost = HOST_LOG_RE.test(left.name) ? 1 : 0;
      const rightHost = HOST_LOG_RE.test(right.name) ? 1 : 0;
      if (leftHost !== rightHost) return rightHost - leftHost;
      return right.mtimeMs - left.mtimeMs;
    })
    .slice(0, LOG_ENTRY_LIMIT);

  const logEntries: ZipEntry[] = [];
  for (const log of logs) {
    // ponytail: 整份读进来再截尾（宿主日志轮转上限 10MB，峰值内存约 30MB）；
    // 要撑更大的文件时改成 open + 只读末尾 LOG_ENTRY_MAX_BYTES。
    const text = deps.readTextFile(join(logDir, log.name));
    // 读的这一刻可能正好被轮转掉：少一个文件，不是错误
    if (text === null) continue;
    logEntries.push({ name: `logs/${log.name}`, data: tailText(text, LOG_ENTRY_MAX_BYTES) });
  }

  const configEntries: ZipEntry[] = [];
  for (const name of CONFIG_FILES) {
    const text = deps.readTextFile(join(deps.dataDir, name));
    if (text === null) continue;
    configEntries.push(textEntry(`config/${name}`, redactConfigText(text)));
  }

  const stats = deps.dbStats();
  const statsText =
    stats === null
      ? `${JSON.stringify({ error: "读不到数据库统计（数据库可能正被占用或已损坏）" }, null, 2)}\n`
      : `${JSON.stringify({ schemaVersion: stats.schemaVersion, tables: stats.tables }, null, 2)}\n`;

  const meta = {
    app: { name: "HiBot", version: deps.version },
    generatedAt: new Date(deps.now).toISOString(),
    runtime: {
      os: deps.platform.os,
      arch: deps.platform.arch,
      node: deps.platform.node,
      electron: deps.platform.electron,
    },
    dataDir: redactHome(deps.dataDir),
    health: deps.health,
  };

  const trailing: ZipEntry[] = [
    textEntry("stats.json", statsText),
    textEntry("NOT-included.txt", notIncludedText()),
  ];
  const entryNames = [
    "meta.json",
    ...configEntries.map((entry) => entry.name),
    ...logEntries.map((entry) => entry.name),
    ...trailing.map((entry) => entry.name),
  ];

  const entries: ZipEntry[] = [
    textEntry("README.txt", readmeText({ version: deps.version, now: deps.now, entryNames })),
    textEntry("meta.json", `${JSON.stringify(meta, null, 2)}\n`),
    ...configEntries,
    ...logEntries,
    ...trailing,
  ];

  const hit = scanSecrets(entries);
  if (hit !== null) return { entries: [], blocked: hit };
  return { entries };
}