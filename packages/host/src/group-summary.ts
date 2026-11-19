import type { LlmProvider } from "@hibot/llm";

/**
 * 群聊摘要的纯逻辑（M3）。
 *
 * 摘要 = 最近 N 条消息 → "谁说了什么" → 一次模型调用 → 一句话 + 几条要点。
 * 这一层不碰库、不碰 HTTP：拼上下文、写提示词、解析模型输出（含降级）都在这里，
 * 宿主测试可以直接把边界情况喂进来（模型回代码块、回一段散文、回空）。
 */

/** 读最近多少条消息。60 ≈ 最近几十轮：再往前的内容连人都记不清了 */
export const SUMMARY_MESSAGE_LIMIT = 60;

/**
 * 少于这么多条就不给总结。
 *
 * "总结"要有东西可总结：两三条寒暄总结出来的是一句废话，还会让用户以为这功能
 * 只会说空话。这里宁可让他先聊几句——那句话本身就是一次有效的说明。
 */
export const SUMMARY_MIN_MESSAGES = 3;

/** 最多留几条要点。再多就不叫要点，叫会议纪要 */
export const SUMMARY_POINTS_MAX = 5;

/**
 * 一句话总述的字数上限。
 *
 * 摘要把整段话塞进 text 是常见的跑偏（尤其降级时模型回了一整篇）；200 字够说完一个群
 * 在聊什么，再长的部分对"扫一眼"没有帮助，只会把下面的要点顶出视野。
 */
export const SUMMARY_TEXT_MAX_CHARS = 200;

/** 单条要点的字数上限：一条 5000 字的"要点"会把面板撑成一堵墙 */
export const SUMMARY_POINT_MAX_CHARS = 120;

/**
 * 单条消息最多带多少字。
 *
 * 一条长回复（贴了一整段日志）就足以把上下文预算吃掉；摘要要的是"聊了什么"，
 * 不是"逐字复述"，所以超长的截断。截断点标一个 …，让人看得出这句话没说完。
 */
const LINE_MAX_CHARS = 500;

/**
 * 摘要请求的系统提示词。
 *
 * 只要求 JSON、并要求 text/points 两个键：结构越小越稳，模型少一个字段照样能读。
 * E2E 的替身也认这一段话（见本文件末尾的 createSummaryMockProvider），
 * 所以这里不要写成随请求变化的模板。
 */
export const SUMMARY_SYSTEM_PROMPT = [
  "你是群聊摘要助手。用户会给你一段群聊记录，形如「名字：内容」。",
  "请用中文总结这个群在聊什么、定下了什么，只输出严格 JSON，不要代码块，不要任何解释：",
  '{"text":"一句话说清这个群聊了什么、定了什么","points":["要点1","要点2","要点3"]}',
  "points 给 2-4 条，每条一句话，不要重复 text 里的原句。",
].join("\n");

/** 一次解析的结果。degraded 只表示"没从 JSON 里读出结构"，不代表没有内容 */
export interface ParsedSummary {
  text: string;
  points: string[];
  degraded: boolean;
}

/** 拼上下文用的最小消息形状：这一层不依赖 store 的行类型，测试喂什么都能拼 */
export interface SummaryLine {
  role: "user" | "assistant" | "system";
  /** 助手消息的作者名；用户消息传 null（显示成「你」） */
  authorName: string | null;
  text: string;
}

/**
 * 一条消息的正文：只取 text 片段。
 *
 * reasoning 是模型的思考过程、tool_call 是工具卡——它们不是"谁说了什么"，
 * 混进摘要只会让模型去总结一堆 JSON 参数。
 */
export function messageText(parts: ReadonlyArray<{ kind: string; content: string }>): string {
  return parts
    .filter((p) => p.kind === "text")
    .map((p) => p.content)
    .join("\n")
    .trim();
}

/** 超长截断：按码点切，表情不会被劈成半个代理对 */
function clipTo(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join("")}…`;
}

/**
 * "谁说了什么"：一条消息一行。
 *
 * 说话人名字必须真的出现在上下文里，否则模型分不清"用户说的"和"同事答的"，
 * 总结里就会把自己的回复当成用户的需求。空消息（只有工具卡）整行跳过。
 */
export function buildTranscript(lines: readonly SummaryLine[]): string {
  const rows: string[] = [];
  for (const line of lines) {
    const text = line.text.trim();
    if (text === "") continue;
    const who =
      line.role === "user"
        ? "你"
        : line.role === "system"
          ? "（系统）"
          : (line.authorName ?? "某位同事");
    rows.push(`${who}：${clipTo(text, LINE_MAX_CHARS)}`);
  }
  return rows.join("\n");
}

/** 发给模型的用户消息：一段说明 + 记录本体 */
export function summarizeInstruction(transcript: string): string {
  return [
    "下面是这个群聊最近的记录（按时间先后）：",
    "",
    transcript,
    "",
    "请按约定的 JSON 总结它。",
  ].join("\n");
}

/**
 * 从一段话里扫出第一个完整的 JSON 值（对象或数组）。
 *
 * 真网关的乱法是"JSON 外面裹了点东西"（代码块、寒暄、结尾的"希望有帮助"），
 * 所以这里不写"先剥代码块、剥不掉再找前后文字"那种瀑布——只有一条规则：
 * 从第一个 { 或 [ 起按括号配平（跳过字符串里的括号与转义），配平处就是终点。
 * 配不平 = 这不是一段完整 JSON，返回 null，交给降级。
 */
function findJsonValue(text: string): string | null {
  const start = text.search(/[[{]/u);
  if (start < 0) return null;
  // charAt 而不是 text[start]：下标访问在 noUncheckedIndexedAccess 下是 string | undefined
  const open = text.charAt(start);
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 第一层键名。抄提示词里的示例时，模型偶尔写成 summary/bullets */
const TEXT_KEYS = ["text", "summary"];
const POINT_KEYS = ["points", "bullets"];

/** 取第一个存在的键：别名的优先级只在这里判一次，下游不再分叉 */
function pickField(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(record, key)) return record[key];
  }
  return undefined;
}

/** 列表项自带的 "- "、"1. "：不剥掉的话界面上会画出"- - 要点" */
function stripListMarker(line: string): string {
  return line.replace(/^\s*(?:[-*•·]+\s*|\d+[.、)]\s*)/u, "").trim();
}

/**
 * 要点：真网关两种都给过——数组，或者一整段"要点1\n要点2"。
 *
 * 非字符串与空串丢掉（模型会把 null/数字塞进列表），逐条截断，最多 SUMMARY_POINTS_MAX 条：
 * 50 条要点不叫要点，界面也不该被它撑爆。
 */
function readPoints(value: unknown): string[] {
  const lines = typeof value === "string" ? value.split("\n") : Array.isArray(value) ? value : [];
  return lines
    .filter((line): line is string => typeof line === "string")
    .map((line) => clipTo(stripListMarker(line), SUMMARY_POINT_MAX_CHARS))
    .filter((line) => line !== "")
    .slice(0, SUMMARY_POINTS_MAX);
}

/** 对象/数组 → 一句话 + 要点。任何一种形状都只经过这里一次 */
function readPayload(value: unknown): { text: string; points: string[] } {
  // 顶层数组 = 模型直接吐了一串要点，语义上就是"只有 points"
  if (Array.isArray(value)) return { text: "", points: readPoints(value) };
  if (typeof value !== "object" || value === null) return { text: "", points: [] };
  const record = value as Record<string, unknown>;
  const text = pickField(record, TEXT_KEYS);
  return {
    text: typeof text === "string" ? clipTo(text.trim(), SUMMARY_TEXT_MAX_CHARS) : "",
    points: readPoints(pickField(record, POINT_KEYS)),
  };
}

/** 降级：模型的原话当总述、要点留空。截断是一道硬闸，别让 5000 字的散文把面板撑爆 */
function degradedFrom(raw: string): ParsedSummary {
  return { text: clipTo(raw, SUMMARY_TEXT_MAX_CHARS), points: [], degraded: true };
}

/**
 * 解析模型输出。**解析失败不是错误**。
 *
 * 只有两条路径，读代码就能看出某个输入走哪条：
 * ① 找得到完整 JSON → 归一化成"一句话 + 要点"，degraded 为 false；
 * ② 找不到 / 解析不了 / JSON 里没有任何可用内容 → 降级：原话当总述，degraded 为 true。
 *
 * 降级不是失败：用户至少能读到那段话，而这比一句"生成失败，请重试"有用得多。
 */
export function parseSummaryOutput(raw: string): ParsedSummary {
  const trimmed = raw.trim();
  const json = findJsonValue(trimmed);
  if (json === null) return degradedFrom(trimmed);
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return degradedFrom(trimmed);
  }

  const { text, points } = readPayload(payload);
  if (text !== "") return { text, points, degraded: false };

  /*
   * 只有要点、没有一句话：把第一点抬成总述，其余留作要点。
   *
   * 为什么不是空 text：摘要区的主位只有一行文字，空着就成了"有要点没结论"的空心块；
   * 为什么不留着第一点：同一句话在屏幕上出现两次比缺一句话更刺眼。
   * 一条要点都没有（空对象、纯数字、{}）= 什么都没总结出来，退回原话。
   */
  const [head, ...rest] = points;
  if (head === undefined) return degradedFrom(trimmed);
  return { text: head, points: rest, degraded: false };
}

/**
 * 【仅测试】E2E 用的假模型：摘要请求回固定 JSON，其它请求原样交给 base。
 *
 * 为什么不是纯回显：回显只能走到降级路径（整段提示词当总述），而 E2E 要证明的是
 * "模型给的一句话与要点真的画在面板上了"。生产路径永远不会构造它——
 * 宿主只在 HIBOT_MOCK_SCRIPT=summary 时接上（见 index.ts）。
 */
export const SUMMARY_MOCK_REPLY = {
  text: "这个群在定周五的周报，顺带提醒补测试。",
  points: ["周五交周报", "回复要顺手补上测试"],
} as const;

/**
 * 【仅测试】"真网关会怎么乱回"的那一份：JSON 外面裹着寒暄与代码块、字段名写成 summary、
 * 要点是一段换行文本而不是数组。E2E 用它证明归一化真的发生在真进程里
 * （面板上读到的是一句话 + 要点，而不是一坨 JSON 文字）。
 *
 * attempt 是这次进程里的第几次摘要调用，写进 text 里让"连点两次有没有叠出两次调用"
 * 变成看得见的东西：真叠了两次，面板上写的就是"第 2 次"。
 */
export function messySummaryReply(attempt: number): string {
  return [
    "好的，以下是我整理的摘要：",
    "```json",
    JSON.stringify(
      {
        summary: `第 ${attempt} 次：这个群在定周五的周报，顺带提醒补测试。`,
        points: "周五交周报\n- 回复要顺手补上测试",
      },
      null,
      2,
    ),
    "```",
    "希望对你有帮助。",
  ].join("\n");
}

/** HIBOT_MOCK_SUMMARY_STYLE 的三个取值：strict（默认，模型听话）/ messy（真网关式乱回）/ prose（纯散文） */
type MockSummaryStyle = "strict" | "messy" | "prose";

/** 怎么替模型回这一句。三种形态各一条分支，读一眼就知道会走哪条 */
function mockSummaryReply(style: MockSummaryStyle, attempt: number): string {
  if (style === "messy") return messySummaryReply(attempt);
  // 纯散文：走降级那条路（整段当总述、要点留空），面板会多一句"没按格式回"
  if (style === "prose") {
    return `第 ${attempt} 次：这个群主要在定周五的周报，顺带提醒大家把测试补上。`;
  }
  return JSON.stringify(SUMMARY_MOCK_REPLY);
}

export function createSummaryMockProvider(base: LlmProvider): LlmProvider {
  const raw = process.env["HIBOT_MOCK_SUMMARY_STYLE"]?.trim();
  const style: MockSummaryStyle = raw === "messy" || raw === "prose" ? raw : "strict";
  let attempts = 0;
  return {
    id: base.id,
    async *chat(request) {
      const system = request.messages.find((m) => m.role === "system")?.content ?? "";
      if (system !== SUMMARY_SYSTEM_PROMPT) {
        yield* base.chat(request);
        return;
      }
      attempts += 1;
      yield { type: "text_delta", text: mockSummaryReply(style, attempts) };
      yield { type: "usage", inputTokens: 100, outputTokens: 20 };
      yield { type: "done", finishReason: "stop" };
    },
  };
}
