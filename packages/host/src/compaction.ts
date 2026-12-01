export const COMPACTION_THRESHOLD = 0.45;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_RECENT_TURNS = 12;

export interface CompactableMessage {
  role: "user" | "assistant" | "system";
  seq: number;
  parts: ReadonlyArray<{ kind: string; content: string }>;
}

export interface CompactionPlan {
  shouldCompact: boolean;
  estimatedPromptTokens: number;
  thresholdTokens: number;
  folded: CompactableMessage[];
  recent: CompactableMessage[];
}

/** Median of the latest three prompt usage samples, rounded up for even sample counts. */
export function estimatePromptTokens(recentInputTokens: readonly number[]): number {
  const values = recentInputTokens
    .filter((value) => Number.isFinite(value) && value >= 0)
    .slice(0, 3)
    .toSorted((a, b) => a - b);
  if (values.length === 0) return 0;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1
    ? values[middle] ?? 0
    : Math.ceil(((values[middle - 1] ?? 0) + (values[middle] ?? 0)) / 2);
}

export function planCompaction(input: {
  messages: readonly CompactableMessage[];
  recentInputTokens: readonly number[];
  contextWindowTokens: number;
  recentTurns?: number;
}): CompactionPlan {
  const samples = input.recentInputTokens.filter((value) => Number.isFinite(value) && value >= 0).slice(0, 3);
  const estimatedPromptTokens = estimatePromptTokens(samples);
  const thresholdTokens = Math.floor(input.contextWindowTokens * COMPACTION_THRESHOLD);
  const recentTurns = Math.max(1, Math.trunc(input.recentTurns ?? DEFAULT_RECENT_TURNS));
  const splitAt = Math.max(0, input.messages.length - recentTurns * 2);
  // 未满三个真实回合时没有稳定中位数，宁可沿用原路径也不误折叠上下文。
  const shouldCompact = samples.length === 3 && estimatedPromptTokens > thresholdTokens && splitAt > 0;
  return {
    shouldCompact,
    estimatedPromptTokens,
    thresholdTokens,
    folded: shouldCompact ? input.messages.slice(0, splitAt) : [],
    recent: shouldCompact ? input.messages.slice(splitAt) : [...input.messages],
  };
}

/** Include the first turn's verbatim text in the model prompt so its facts remain recoverable. */
export function compactionPrompt(messages: readonly CompactableMessage[]): string {
  const transcript = messages
    .map((message) => {
      const text = message.parts.filter((part) => part.kind === "text").map((part) => part.content).join("").trim();
      if (text === "") return "";
      const speaker = message.role === "user" ? "用户" : message.role === "assistant" ? "助手" : "系统";
      return `${speaker}：${text}`;
    })
    .filter((line) => line !== "")
    .join("\n");
  return `请将以下较早对话压缩为忠实、具体的摘要。保留用户目标、约束、决定、未完成事项和第一轮的关键信息；不得猜测或补充原文没有的事实。\n\n${transcript}`;
}

export const MAX_ORIGINAL_ITEMS = 200;
export const MAX_ORIGINAL_BYTES = 64 * 1024;

export interface CompactionOriginalEntry {
  id: string;
  text: string;
}

export interface CompactionOriginalPayload {
  original: CompactionOriginalEntry[];
  /** 条数或字节超上限而截断：界面要说明「只留了最近的一部分」。 */
  originalTruncated: boolean;
  /** 有消息命中密钥判定被整条跳过：宁可少一条，也不把密钥写进消息流。 */
  originalRedacted: boolean;
}

function textOf(message: CompactableMessage): string {
  return message.parts
    .filter((part) => part.kind === "text")
    .map((part) => part.content)
    .join("")
    .trim();
}

/**
 * 被折叠那批消息的原文，给界面「展开看原文」用。
 * 从最近的一条往回收：超过条数或字节上限就停并标 originalTruncated；
 * 命中密钥判定的整条跳过并标 originalRedacted（原文进的是消息流，和诊断包同一套判据）。
 */
export function buildOriginalPayload(
  folded: readonly (CompactableMessage & { id?: string })[],
  options: { isSecret?: (text: string) => boolean; maxItems?: number; maxBytes?: number } = {},
): CompactionOriginalPayload {
  const maxItems = Math.max(1, Math.trunc(options.maxItems ?? MAX_ORIGINAL_ITEMS));
  const maxBytes = Math.max(1, Math.trunc(options.maxBytes ?? MAX_ORIGINAL_BYTES));
  const picked: CompactionOriginalEntry[] = [];
  let bytes = 0;
  let originalTruncated = false;
  let originalRedacted = false;
  for (let index = folded.length - 1; index >= 0; index -= 1) {
    const message = folded[index];
    if (message === undefined) continue;
    const text = textOf(message);
    if (text === "") continue;
    if (options.isSecret?.(text) === true) {
      originalRedacted = true;
      continue;
    }
    const size = Buffer.byteLength(text, "utf8");
    if (picked.length >= maxItems || bytes + size > maxBytes) {
      originalTruncated = true;
      break;
    }
    picked.push({ id: message.id ?? String(message.seq), text });
    bytes += size;
  }
  // 收回来的顺序是「从新到旧」，界面上要按时间正序展开。
  return { original: picked.toReversed(), originalTruncated, originalRedacted };
}

export async function compactContext<T extends CompactableMessage>(input: {
  messages: readonly T[];
  recentInputTokens: readonly number[];
  contextWindowTokens: number;
  recentTurns?: number;
  summarize: (prompt: string) => Promise<string>;
}): Promise<CompactionPlan & { summary: string | null }> {
  const plan = planCompaction(input);
  if (!plan.shouldCompact) return { ...plan, summary: null };
  const summary = (await input.summarize(compactionPrompt(plan.folded))).trim();
  if (summary === "") throw new Error("压缩模型返回了空摘要");
  return { ...plan, summary };
}
