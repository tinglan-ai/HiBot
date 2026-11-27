import type { ZipEntry } from "./zip.js";

/**
 * 密钥判据（《30-工程/05》§3.2 的第三条红线）。
 *
 * **诊断包与记忆共用这一份**：两处各写一套正则，迟早出现「诊断包能拦、记忆不拦」，
 * 而记忆那一侧漏一次的代价是把密钥注入下一轮上下文、发给网关。
 *
 * 三层分工，判据只有一份：
 * - `SECRET_RULES`：只认文本，不认识"诊断包"或"记忆"；
 * - `scanText`：一段文本 → 第一条命中的规则与行号（记忆用它判一条内容）；
 * - `scanSecrets`：打包遍历所有 entry（诊断包用它整包作废）。
 */

/**
 * 一次命中：规则名 + 行号（1 起）。
 *
 * **故意不含命中的那串字符**：错误信息会显示给用户、会进日志、会出现在截图里，
 * 把它带出来等于用一份"报错"泄漏一次密钥。只报规则名与位置，足够定位泄漏点。
 */
export interface SecretLineHit {
  rule: string;
  line: number;
}

/** 打包里的命中：多一个文件名 */
export interface SecretHit extends SecretLineHit {
  file: string;
}

/**
 * 三条密钥模式，与《06》§4.3 的第 3 步对齐。
 *
 * 阈值取得比"厂商真密钥"短一点也不行：短了会命中普通单词（诊断包误报会让用户永远
 * 导不出包，记忆误报会让 Bot 连"我用 Windows"都记不下），长了会漏掉截断的密钥。
 * 20 / 20 / 16 这三个数是设计文档定的，不在这里自己调。
 */
const SECRET_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "sk- 开头的 API Key", pattern: /sk-[A-Za-z0-9_-]{20,}/g },
  { name: "Bearer 认证头", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/g },
  { name: "api_key 赋值", pattern: /api[_-]?key["'\s:=]+[A-Za-z0-9_-]{16,}/gi },
];

const DECODER = new TextDecoder();

/** 一行文本命中的规则名；没有命中返回 null */
function matchLine(line: string): string | null {
  for (const rule of SECRET_RULES) {
    // 正则带 g，跨行复用必须把 lastIndex 归零，否则第二行开始会漏检
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(line)) return rule.name;
  }
  return null;
}

/**
 * 一段纯文本里有没有密钥：返回第一条命中的规则与行号。
 *
 * 只报第一条：反正这条内容不会写、整包也要作废，列出十条只会让人觉得"到处都漏了"。
 */
export function scanText(text: string): SecretLineHit | null {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rule = matchLine(lines[index] ?? "");
    if (rule !== null) return { rule, line: index + 1 };
  }
  return null;
}

/** 扫描所有 entry，返回第一条命中（诊断包用：命中就让整包作废） */
export function scanSecrets(entries: readonly ZipEntry[]): SecretHit | null {
  for (const entry of entries) {
    const hit = scanText(DECODER.decode(entry.data));
    if (hit !== null) return { ...hit, file: entry.name };
  }
  return null;
}

/** 命中时给用户看的那句话：说清位置与规则，但**不含命中的内容本身** */
export function describeSecretHit(hit: SecretHit): string {
  return `诊断包里检测到疑似密钥（${hit.rule}，${hit.file} 第 ${hit.line} 行），已中止导出。这不是你的操作问题：请把这句话反馈给我们，代码里有一个该修的地方。`;
}
