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
function clip(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= LINE_MAX_CHARS) return text;
  return `${chars.slice(0, LINE_MAX_CHARS).join("")}…`;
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
    rows.push(`${who}：${clip(text)}`);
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

/** 模型输出里可能包着代码块；剥掉再解析，剩下的原样不猜 */
function stripCodeFence(raw: string): string {
  const text = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
  return fenced?.[1]?.trim() ?? text;
}

/** 只留非空字符串要点，去掉首尾空白，最多 SUMMARY_POINTS_MAX 条 */
function readPoints(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((p): p is string => typeof p === "string")
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .slice(0, SUMMARY_POINTS_MAX);
}

/**
 * 解析模型输出。**解析失败不是错误**。
 *
 * 模型没按 JSON 回（回了一段散文、忘了引号、多写了一句解释）时，把整段话当成
 * 总述、要点留空，并标 degraded。界面上不许出现"摘要失败"：用户至少能读到那段话，
 * 而这比一句"生成失败，请重试"有用得多。
 */
export function parseSummaryOutput(raw: string): {
  text: string;
  points: string[];
  degraded: boolean;
} {
  const trimmed = raw.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(trimmed));
  } catch {
    return { text: trimmed, points: [], degraded: true };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { text: trimmed, points: [], degraded: true };
  }
  const record = parsed as Record<string, unknown>;
  const text = typeof record["text"] === "string" ? record["text"].trim() : "";
  // 有 JSON 但没有 text：等于没总结出"一句话"，退回整段原话
  if (text === "") return { text: trimmed, points: [], degraded: true };
  return { text, points: readPoints(record["points"]), degraded: false };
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

export function createSummaryMockProvider(base: LlmProvider): LlmProvider {
  return {
    id: base.id,
    async *chat(request) {
      const system = request.messages.find((m) => m.role === "system")?.content ?? "";
      if (system !== SUMMARY_SYSTEM_PROMPT) {
        yield* base.chat(request);
        return;
      }
      yield { type: "text_delta", text: JSON.stringify(SUMMARY_MOCK_REPLY) };
      yield { type: "usage", inputTokens: 100, outputTokens: 20 };
      yield { type: "done", finishReason: "stop" };
    },
  };
}
