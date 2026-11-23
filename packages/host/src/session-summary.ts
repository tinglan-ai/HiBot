import { toolActionLabel } from "@hibot/protocol";

/**
 * 会话摘要（《10-架构/03》§5.1 三层记忆里的"短期记忆"层）。
 *
 * 文档的原方案是"内核在压缩时用便宜模型写一份 ≤2000 token 的摘要"。这里的简化版
 * **一次模型都不调**：每轮对话结束后，把"用户想要什么 + Bot 干了什么 + 结论是什么"
 * 按固定规则拼成一句话落库。取舍有三条：
 *
 * ① 省钱。摘要要每轮都写，模型调用按轮数乘起来，比正文本身还贵；而一句话摘要
 *    对"这个会话在干嘛"的用处，模板化拼出来已经够了。
 * ② 可测。规则是纯函数，边界情况（空会话、短轮次、坏输入）能直接喂进来，不必为它
 *    造一个假网关，也不会出现"模型今天总结得很随机"这种不可复现的失败。
 * ③ 诚实。模板只会说它真的看得到的三件事：用户的话、用过的工具、回复的首句。
 *    模型写的那份摘要读起来更像人话，但也更容易编出没发生过的事。
 *
 * 这一层不碰库、不碰 HTTP：读消息、调 store 都在宿主的路由/回合收尾处。
 */

/** 一句话摘要的字数上限。"一眼扫完"的尺度，也是列表里一行小字的量级 */
export const TURN_SUMMARY_MAX_CHARS = 120;

/**
 * 少于这么多字、且一个工具都没调，就不生成。
 *
 * "帮我看看"四个字 = 这一轮什么都没发生。为它写一条摘要是把噪音存进库，
 * 几轮之后摘要里全是"问了几句"。8 字是"能说清一件事"的下限
 * （「看看」2 字、「这个目录为什么少了个文件」13 字）。
 */
export const TURN_SUMMARY_MIN_USER_CHARS = 8;

/** 合并后整段摘要的字数上限；超了从最老的一段开始砍 */
export const SESSION_SUMMARY_MAX_CHARS = 400;

/** 段落分隔符。摘要是一段段追加出来的，"；"是唯一的分段依据 */
export const SUMMARY_SEPARATOR = "；";

/** 一轮里最多点出几个动作。塞七八个动作进去就不叫摘要了 */
const MAX_ACTIONS = 3;

/** 引用回复首句的字数上限 */
const CONCLUSION_MAX_CHARS = 40;

export interface TurnSummaryInput {
  /**
   * 这一轮用户说的所有话。
   *
   * 传整段而不是只传最后一句："意图"取最后一句，但整段里可能有路径。
   */
  userText?: string;
  /** 这一轮 Bot 最终的回复正文。纯工具回合可能没有正文 */
  assistantText?: string;
  /** 这一轮实际调用过的工具名。可重复、可含空串，这里自己去重 */
  toolNames?: readonly string[];
}

/** 按码点算字数：按 UTF-16 码元算会把 emoji 当两个字 */
function lengthOf(text: string): number {
  return Array.from(text).length;
}

/**
 * 按码点截断到最多 max 个字。
 *
 * 按码元切会把 emoji 劈成半个代理对，列表里显示成""；省略号吃掉一格而不是加在外面——
 * 调用方给的是"最多多少字"这个预算，结果不能超出去（合并摘要的 400 字上限靠它兜底）。
 */
function clipTo(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/**
 * 用户最后一句。
 *
 * 意图要的是这一轮最后的诉求：前面几段常常只是背景（「我在重构导出那块……」），
 * 最后一句才是「所以你帮我看看」。按中文句末标点与换行切。
 */
function lastSentence(text: string): string {
  const parts = text
    .split(/[。！？!?\n\r]+/u)
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return parts.at(-1) ?? "";
}

/**
 * 用户话里像路径的那一段："D:\项目"、"D:/项目"、"/var/log"。
 *
 * 为什么这么挑剔：如果不限定形状，「改/删」里的斜杠也会被当成路径，摘要就会写出
 * 「帮他改「/删」」这种东西。只认两种——盘符开头，或至少两级的 POSIX 路径。
 *
 * 路径值得单独摘出来：它是摘要里唯一"可回溯"的东西——用户看到「D:\项目」能立刻
 * 想起这是哪件事，看到「这个目录」不能。
 *
 * ponytail: 路径到空白/标点为止，所以「看一下D:\项目的结构」会把"的结构"一起吃进引号里。
 * 真路径后面通常跟着空格或标点，这种错只影响那一个引号里的字，不影响识别。
 * 要更准就得上分词，那不是一个摘要需要的精度。
 */
const PATH_PATTERN = /[A-Za-z]:[\\/][^\s，。；、：""''「」（）]+|\/(?:[\w.-]+\/)+[\w.-]*/u;

function firstPath(text: string): string | null {
  const match = PATH_PATTERN.exec(text);
  if (match === null) return null;
  // 句尾的标点不属于路径：使用者打下"看一下 D:\项目。"时，句号不是文件名的一部分
  const path = match[0].replace(/[.,;:，。；：]+$/u, "");
  return path === "" ? null : path;
}

/**
 * 意图动词。**取第一条命中的规则**，所以下面的顺序就是优先级。
 *
 * 顺序的取舍：
 * - 删除在最前：它最不可能被误读，也最该被记住（"那轮到底删了什么"）。
 * - "改"在"写"之前：「改成这个写法」是改，不是又写一个文件。
 * - "跑"在"查"之前：「跑一下测试看看」的主语是跑。
 * - 查/看最后：几乎所有问句里都有"看"（「我看看这段为什么报错」），
 *   它挡在前面会把"改"和"跑"全吃掉。
 */
const INTENT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:删|移除|去掉|清掉|清理)/u, "删"],
  [/(?:改|修|重构|优化|调整|换成|换掉)/u, "改"],
  [/(?:写|新建|创建|实现|生成|做|加)/u, "写"],
  [/(?:跑|运行|执行|测试|构建|装)/u, "跑"],
  [/(?:看|查|找|搜|读|打开|翻)/u, "查"],
];

/** 一句话都没命中时按"问"记：用户确实说了 8 个字以上，那一轮就是问了个问题 */
const DEFAULT_INTENT = "问";

function intentVerb(sentence: string): string {
  for (const [pattern, verb] of INTENT_RULES) {
    if (pattern.test(sentence)) return verb;
  }
  return DEFAULT_INTENT;
}

/**
 * 工具 → 一组动作词。
 *
 * 用 protocol 的 toolActionLabel：审批卡、工具卡、摘要必须是同一份词表，否则同一件事
 * 在三个地方叫三个名字，用户得先学会三套黑话。去重保序（先做的先说），截到 3 个；
 * 没登记的工具给"调用工具"，不猜它在干什么。
 */
function actionPhrase(toolNames: readonly string[]): string {
  const labels: string[] = [];
  for (const raw of toolNames) {
    const tool = raw.trim();
    if (tool === "") continue;
    const label = toolActionLabel(tool);
    if (!labels.includes(label)) labels.push(label);
    if (labels.length === MAX_ACTIONS) break;
  }
  return labels.join("、");
}

/**
 * 回复的首句。
 *
 * 首句承担"结论"（「有 3 个包」「没有发现报错」），后面是实现过程与细节，一句摘要
 * 里读不到那儿。
 *
 * 取"第一行正文"而不是"第一行"：回复常常以 `## 结论` 这样的章节名开头，那是标题不是
 * 结论——把它摘进摘要会得到「回复「结论」」这种废话。行首的列表标记（> - * 1.）也要剥，
 * 否则摘要里会出现「回复「- 有 3 个包」」。
 */
function firstSentence(text: string): string {
  const line =
    text
      .split(/[\n\r]+/u)
      .map((raw) => raw.trim())
      .find((raw) => raw !== "" && !raw.startsWith("#")) ?? "";
  const cleaned = line.replace(/^(?:[>*\-•·]+\s*|\d+[.、)]\s*)/u, "").trim();
  const head = cleaned.split(/[。！？!?；;]/u)[0]?.trim() ?? "";
  return head === "" ? cleaned : head;
}

/**
 * 把这一轮压成一句话。**太短的一轮返回 null**（不写库）。
 *
 * 输出形状：`帮他<动作>「<对象>」，回复「<结论>」`
 * - 例：`帮他看目录「D:\项目」，回复「目录下有 3 个包」`
 * - 例（没调工具）：`帮他查，回复「少了文件名」`
 *
 * 三段各自有唯一来源，读代码就能看出某个输入走哪条分支：
 * 动作 ← 工具调用（没工具时才用意图动词）；对象 ← 用户话里的路径（没有就整段省略）；
 * 结论 ← 回复首句（没有正文就整段省略）。
 */
export function summarizeTurn(input: TurnSummaryInput): string | null {
  const sentence = lastSentence(input.userText ?? "");
  const toolNames = (input.toolNames ?? []).filter((name) => name.trim() !== "");

  // 太短的一轮：用户没说什么、也没动手。调了工具就另算——那一轮确实动过手
  if (toolNames.length === 0 && lengthOf(sentence) < TURN_SUMMARY_MIN_USER_CHARS) return null;

  const actions = actionPhrase(toolNames);
  /*
   * 有工具时动作来自工具（它真的做了什么，比用户"想要什么"更可靠）；没工具时才退回
   * 用户最后一句的意图动词。两者同时塞进一句话会变成「想删 + 看目录」两条并列，
   * 读起来像那一轮发生了两件事。
   */
  const head = actions === "" ? `帮他${intentVerb(sentence)}` : `帮他${actions}`;
  /*
   * 对象只有"路径"一种形式，**不引用用户原话**：
   * - 调了工具的回合会变成「帮他看目录「帮我看看这个目录」」——同一件事说了两遍；
   * - 没调工具的回合会变成「帮他跑「你帮我跑一下测试」」——动词重复，20 个字里
   *   有 30% 是废话。
   * 原话里真正的信息（到底问的是什么）由后面的结论那一段承担。
   */
  const path = firstPath(sentence);
  const withTarget = path === null ? head : `${head}「${path}」`;

  // 结论省略而不是硬凑一句"完成了"：没有正文的回合（只调工具、或回复为空）
  // 说"回复了"是在编事实
  const conclusion = firstSentence(input.assistantText ?? "");
  const full =
    conclusion === ""
      ? withTarget
      : `${withTarget}，回复「${clipTo(conclusion, CONCLUSION_MAX_CHARS)}」`;
  return clipTo(full, TURN_SUMMARY_MAX_CHARS);
}

/**
 * 把新的一句接到旧摘要后面。**追加，不是覆盖**。
 *
 * 为什么追加：摘要是"这个会话到目前为止干了什么"。每轮覆盖等于只留最后一轮，
 * 那和一个会话标题没区别。
 *
 * 为什么按"；"分段并砍最老的一段：整段总长必须有个上限（文档给的是 2000 token，
 * 这里 400 字），否则一个长会话的摘要会长到没人读。砍最老的而不是最新的——
 * 摘要的用途是"回头看一眼现在在干嘛"，最近几轮才是接得上的上下文。
 *
 * 坏数据（null、空串、只有分隔符）一律不崩：切完过滤掉空段就退化成"只有新的一句"。
 */
export function mergeSummary(previous: string | null, next: string): string {
  const segments = (previous ?? "")
    .split(SUMMARY_SEPARATOR)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  const fresh = next.trim();
  if (fresh !== "") segments.push(fresh);

  while (
    segments.length > 1 &&
    lengthOf(segments.join(SUMMARY_SEPARATOR)) > SESSION_SUMMARY_MAX_CHARS
  ) {
    segments.shift();
  }

  const merged = segments.join(SUMMARY_SEPARATOR);
  /*
   * 单段自己就超长（手写数据、或将来调大单句上限）时截断是最后一道闸：
   * "≤400 字"这个契约要同时对库和界面成立，不能因为只有一段就放行。
   */
  return lengthOf(merged) > SESSION_SUMMARY_MAX_CHARS
    ? clipTo(merged, SESSION_SUMMARY_MAX_CHARS)
    : merged;
}
